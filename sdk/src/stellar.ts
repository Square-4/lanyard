// Thin helpers over @stellar/stellar-sdk: send transactions, read contracts,
// and sign Soroban auth entries through Lanyard's badge tree (CAP-71).
// Runs in Node and in the browser: no Node APIs in here.
import {
  Address,
  BASE_FEE,
  Keypair,
  Networks,
  Operation,
  StrKey,
  TransactionBuilder,
  authorizeEntry,
  buildWithDelegatesEntry,
  hash,
  rpc,
  scValToNative,
  xdr,
  Contract,
  Account,
  type Transaction,
} from '@stellar/stellar-sdk';

export const RPC_URL = 'https://soroban-testnet.stellar.org';
export const PASSPHRASE = Networks.TESTNET;
export const server = new rpc.Server(RPC_URL);

/** Who approves for one address that the call needs authorization from. */
export type Approval =
  /** A Lanyard team account: these badges approve, each through its person's key. */
  | { kind: 'team'; account: string; badges: { badge: string; key: Keypair }[] }
  /** A badge approving for itself (rotate): its current key signs. */
  | { kind: 'badge'; badge: string; key: Keypair }
  /** A plain G account (e.g. the new key in rotate/recover). */
  | { kind: 'key'; key: Keypair };

export interface Sent {
  ok: true;
  hash: string;
  ledger: number;
  returnValue?: unknown;
}
export interface Refused {
  ok: false;
  /** e.g. "NotEnoughSigners", decoded from the contract error code. */
  reason: string;
  code?: number;
  detail: string;
}

export const ERRORS: Record<number, string> = {
  1: 'NoSigners',
  2: 'NotAMember',
  3: 'NotEnoughSigners',
  4: 'BadThresholds',
  5: 'AlreadyMember',
  6: 'TooManyMembers',
  7: 'BadLimit',
  8: 'DuplicateKey',
  9: 'WrongOrg',
  10: 'NotEnoughBalance', // from the token contract
  20: 'NotABadge',
  101: 'Revoked',
  102: 'NoKey',
  103: 'WrongKey',
  104: 'SameKey',
  105: 'RecoveryPending',
  106: 'NoRecovery',
  107: 'TooEarly',
  108: 'BadDelay',
};

/** Contract error codes recorded in a failed simulation's diagnostic events. */
function contractCodes(events: xdr.DiagnosticEvent[] = []): number[] {
  const codes: number[] = [];
  for (const d of events) {
    const body = d.event.body;
    if (body.type !== 'v0') continue;
    for (const v of [...body.v0.topics, body.v0.data]) {
      if (v.type === 'scvError' && v.error.type === 'sceContract') codes.push(v.error.contractCode);
    }
  }
  return codes;
}

/** Turn a refusal into the most specific reason: the badge's own error if
 *  there is one (the root cause), else the account's, else the host's. */
export function decodeRefusal(text: string, events?: xdr.DiagnosticEvent[]): Refused {
  const fromText = [...text.matchAll(/Error\(Contract, #(\d+)\)/g)].map((m) => Number(m[1]));
  const codes = [...contractCodes(events), ...fromText];
  const code = codes.find((c) => c >= 100) ?? codes[0];
  const reason =
    code !== undefined
      ? (ERRORS[code] ?? `Error(Contract, #${code})`)
      : /Auth, InvalidAction/.test(text)
        ? 'AuthRefused'
        : 'Failed';
  return { ok: false, reason, code, detail: text.slice(0, 600) };
}

function credAddress(entry: xdr.SorobanAuthorizationEntry): string | null {
  const c = entry.credentials;
  if (c.type === 'sorobanCredentialsAddress') return Address.fromScAddress(c.address.address).toString();
  if (c.type === 'sorobanCredentialsAddressV2') return Address.fromScAddress(c.addressV2.address).toString();
  return null; // source-account credentials: covered by the tx signature
}

async function signEntries(
  entries: xdr.SorobanAuthorizationEntry[],
  approvals: Approval[],
  validUntil: number,
): Promise<xdr.SorobanAuthorizationEntry[]> {
  const out: xdr.SorobanAuthorizationEntry[] = [];
  for (const entry of entries) {
    const who = credAddress(entry);
    if (!who) {
      out.push(entry);
      continue;
    }
    const a = approvals.find((x) =>
      x.kind === 'team' ? x.account === who : x.kind === 'badge' ? x.badge === who : x.key.publicKey() === who,
    );
    if (!a) throw new Error(`no approval given for ${who}`);
    if (a.kind === 'key') {
      out.push(await authorizeEntry(entry, a.key, validUntil, PASSPHRASE));
    } else if (a.kind === 'badge') {
      let e = buildWithDelegatesEntry({ entry, validUntilLedgerSeq: validUntil, delegates: [{ address: a.key.publicKey() }] });
      e = await authorizeEntry(e, a.key, validUntil, PASSPHRASE, a.key.publicKey());
      out.push(e);
    } else {
      // account -> [badge -> key]. Only the keys sign; badges and the account
      // carry no signature of their own and check the tree in __check_auth.
      let e = buildWithDelegatesEntry({
        entry,
        validUntilLedgerSeq: validUntil,
        delegates: a.badges.map((b) => ({ address: b.badge, nestedDelegates: [{ address: b.key.publicKey() }] })),
      });
      for (const b of a.badges) e = await authorizeEntry(e, b.key, validUntil, PASSPHRASE, b.key.publicKey());
      out.push(e);
    }
  }
  return out;
}

export const sleep = (ms: number) => new Promise((res) => setTimeout(res, ms));

/** Send a signed transaction, retrying while the network asks us to. */
export async function send(tx: Transaction): Promise<rpc.Api.SendTransactionResponse> {
  for (let i = 0; ; i++) {
    const sent = await server.sendTransaction(tx);
    if (sent.status !== 'TRY_AGAIN_LATER' || i === 5) return sent;
    await sleep(3000);
  }
}

export async function waitFor(hashHex: string): Promise<rpc.Api.GetTransactionResponse> {
  for (let i = 0; i < 90; i++) {
    const r = await server.getTransaction(hashHex);
    if (r.status !== rpc.Api.GetTransactionStatus.NOT_FOUND) return r;
    await sleep(1000);
  }
  throw new Error(`timed out waiting for ${hashHex}`);
}

/** Simulate, sign auth through the badge tree, re-simulate, submit. */
export async function invoke(
  payer: Keypair,
  contractId: string,
  method: string,
  args: xdr.ScVal[],
  approvals: Approval[] = [],
): Promise<Sent | Refused> {
  const op = new Contract(contractId).call(method, ...args);
  return submitOp(payer, op, approvals);
}

export async function submitOp(payer: Keypair, op: xdr.Operation, approvals: Approval[] = []): Promise<Sent | Refused> {
  // build() bumps the account's sequence, and we build twice (simulate, then
  // simulate again with signed auth), so start each build from the same number.
  const seq = (await server.getAccount(payer.publicKey())).sequenceNumber();
  const build = (o: xdr.Operation) =>
    new TransactionBuilder(new Account(payer.publicKey(), seq), { fee: BASE_FEE, networkPassphrase: PASSPHRASE })
      .addOperation(o)
      .setTimeout(120)
      .build();

  let tx = build(op);
  const first = await server.simulateTransaction(tx);
  if (rpc.Api.isSimulationError(first)) return decodeRefusal(first.error, first.events);

  const entries = first.result?.auth ?? [];
  if (entries.some((e) => credAddress(e))) {
    // Simulation runs in recording mode and never calls __check_auth. Sign the
    // entries, then simulate again so the host runs the real checks (and so
    // the footprint includes what __check_auth reads and writes).
    const validUntil = first.latestLedger + 120;
    const signed = await signEntries(entries, approvals, validUntil);
    const body = op.body;
    if (body.type !== 'invokeHostFunction') throw new Error('not a contract call');
    const fn = body.invokeHostFunctionOp.hostFunction;
    tx = build(Operation.invokeHostFunction({ func: fn, auth: signed }));
    const second = await server.simulateTransaction(tx);
    if (rpc.Api.isSimulationError(second)) return decodeRefusal(second.error, second.events);
    tx = rpc.assembleTransaction(tx, second).build();
  } else {
    tx = rpc.assembleTransaction(tx, first).build();
  }
  tx.sign(payer);
  const sent = await send(tx);
  // Past this point the contracts have said yes in simulation, so a failure is
  // trouble with the network or the transaction, never a refusal: throw.
  if (sent.status !== 'PENDING' && sent.status !== 'DUPLICATE')
    throw new Error(`the network rejected the transaction: ${sent.errorResult?.result.type ?? sent.status}`);
  const done = await waitFor(sent.hash);
  if (done.status !== rpc.Api.GetTransactionStatus.SUCCESS) throw new Error(`transaction ${sent.hash} ended as ${done.status}`);
  const rv = done.returnValue ? scValToNative(done.returnValue) : undefined;
  return { ok: true, hash: sent.hash, ledger: done.ledger, returnValue: rv };
}

/** Read-only call: simulate with a throwaway source account. */
export async function read<T = unknown>(contractId: string, method: string, args: xdr.ScVal[] = []): Promise<T> {
  const src = new Account(Keypair.random().publicKey(), '0');
  const tx = new TransactionBuilder(src, { fee: BASE_FEE, networkPassphrase: PASSPHRASE })
    .addOperation(new Contract(contractId).call(method, ...args))
    .setTimeout(30)
    .build();
  const r = await server.simulateTransaction(tx);
  if (rpc.Api.isSimulationError(r)) throw new Error(`${method}: ${r.error.slice(0, 300)}`);
  return scValToNative(r.result!.retval) as T;
}

/** The C… address createCustomContract will produce for (deployer, salt). */
export function predictContractId(deployer: string, salt: Uint8Array): string {
  const preimage = xdr.HashIdPreimage.envelopeTypeContractId(
    new xdr.HashIdPreimageContractId({
      networkId: hash(PASSPHRASE),
      contractIdPreimage: xdr.ContractIdPreimage.contractIdPreimageFromAddress(
        new xdr.ContractIdPreimageFromAddress({ address: new Address(deployer).toScAddress(), salt }),
      ),
    }),
  );
  return StrKey.encodeContract(hash(preimage.toXDR()));
}

export async function friendbot(pub: string): Promise<void> {
  const r = await fetch(`https://friendbot.stellar.org/?addr=${pub}`);
  if (!r.ok && !(await r.text()).includes('createAccountAlreadyExist')) throw new Error(`friendbot ${r.status}`);
}

export const explorerTx = (h: string) => `https://stellar.expert/explorer/testnet/tx/${h}`;
export const explorerContract = (c: string) => `https://stellar.expert/explorer/testnet/contract/${c}`;
export const explorerAccount = (g: string) => `https://stellar.expert/explorer/testnet/account/${g}`;
