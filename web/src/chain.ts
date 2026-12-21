// Read-only access to a Lanyard org on Testnet. No keys, no signing:
// every value on the page comes from simulating a read call over RPC.
import {
  Account,
  Address,
  BASE_FEE,
  Contract,
  Keypair,
  Networks,
  TransactionBuilder,
  rpc,
  scValToNative,
  xdr,
} from '@stellar/stellar-sdk';

export interface Step {
  n: number;
  title: string;
  who: string;
  expect: 'ok' | 'refused';
  ok: boolean;
  hash?: string;
  ledger?: number;
  reason?: string;
  at: string;
}

export interface Deployment {
  network: string;
  rpcUrl: string;
  createdAt: string;
  xlm: string;
  wasmHashes: { badge: string; teamAccount: string };
  payer: string;
  vendor: string;
  badges: { name: string; label: string; id: string }[];
  accounts: { name: string; id: string; note: string }[];
  keys: Record<string, string>;
  setupTx: Record<string, string>;
  lifecycle: Step[];
}

export interface BadgeState {
  id: string;
  label: string;
  key: string;
  keyVersion: number;
  revoked: boolean;
  org: string;
}

export interface AccountState {
  id: string;
  name: string;
  note: string;
  members: string[];
  threshold: number;
  largeThreshold: number;
  balance: bigint;
  dailyLimit: bigint | null;
  spentToday: bigint;
}

export async function loadDeployment(run: 'reference' | 'last'): Promise<Deployment> {
  const r = await fetch(run === 'last' ? './last-run.json' : './testnet.json', { cache: 'no-store' });
  if (!r.ok) throw new Error(run === 'last' ? 'No local run yet. Run `npm run demo` first.' : 'testnet.json is missing');
  return r.json();
}

function reader(rpcUrl: string) {
  const server = new rpc.Server(rpcUrl);
  return async function read<T>(contractId: string, method: string, args: xdr.ScVal[] = []): Promise<T> {
    const src = new Account(Keypair.random().publicKey(), '0');
    const tx = new TransactionBuilder(src, { fee: BASE_FEE, networkPassphrase: Networks.TESTNET })
      .addOperation(new Contract(contractId).call(method, ...args))
      .setTimeout(30)
      .build();
    const sim = await server.simulateTransaction(tx);
    if (rpc.Api.isSimulationError(sim)) throw new Error(`${method}: ${sim.error.slice(0, 200)}`);
    return scValToNative(sim.result!.retval) as T;
  };
}

export async function loadState(d: Deployment): Promise<{ badges: BadgeState[]; accounts: AccountState[]; ledger: number }> {
  const read = reader(d.rpcUrl);
  const a = (s: string) => new Address(s).toScVal();
  const badges = await Promise.all(
    d.badges.map(async (b) => {
      const i = await read<{ org: string; key: string; label: string; revoked: boolean; key_version: number }>(b.id, 'info');
      return { id: b.id, label: i.label, key: i.key, keyVersion: i.key_version, revoked: i.revoked, org: i.org };
    }),
  );
  const accounts = await Promise.all(
    d.accounts.map(async (acc) => {
      const [members, policy, balance, dailyLimit, spentToday] = await Promise.all([
        read<string[]>(acc.id, 'members'),
        read<{ threshold: number; large_threshold: number }>(acc.id, 'policy'),
        read<bigint>(d.xlm, 'balance', [a(acc.id)]),
        read<bigint | null>(acc.id, 'daily_limit', [a(d.xlm)]),
        read<bigint>(acc.id, 'spent_today', [a(d.xlm)]),
      ]);
      return {
        id: acc.id,
        name: acc.name,
        note: acc.note,
        members,
        threshold: policy.threshold,
        largeThreshold: policy.large_threshold,
        balance,
        dailyLimit: dailyLimit ?? null,
        spentToday,
      };
    }),
  );
  const ledger = (await new rpc.Server(d.rpcUrl).getLatestLedger()).sequence;
  return { badges, accounts, ledger };
}

export const short = (s: string, n = 4) => `${s.slice(0, n)}…${s.slice(-n)}`;
export const xlm = (v: bigint) => {
  const n = Number(v) / 1e7;
  return n.toLocaleString('en-US', { maximumFractionDigits: 2 });
};
export const expert = {
  tx: (h: string) => `https://stellar.expert/explorer/testnet/tx/${h}`,
  contract: (c: string) => `https://stellar.expert/explorer/testnet/contract/${c}`,
  account: (g: string) => `https://stellar.expert/explorer/testnet/account/${g}`,
};
