// Reads a whole org from Testnet in one RPC call: the storage of its badges
// and accounts, straight from the ledger. No keys, no signing.
import { Address, scValToNative, xdr } from '@stellar/stellar-sdk';
import { server } from './stellar.ts';

/** The public description of an org: what deployments/*.json holds. */
export interface OrgIds {
  xlm: string;
  badges: { name: string; label: string; id: string }[];
  accounts: { name: string; id: string }[];
}

export interface BadgeState {
  id: string;
  name: string;
  label: string;
  org: string;
  key: string;
  keyVersion: number;
  revoked: boolean;
  /** The badge code is its own, so it can never change. False if it borrows
   *  its code from a reference (CAP-85) whose owner could swap it: don't list
   *  such a badge. Only the ledger entry shows this, contracts can't see it. */
  ownCode: boolean;
  /** Notice period of a recovery, in seconds. */
  recoveryDelay: number;
  /** A recovery under way; `readyAt` in unix seconds. */
  pending: { newKey: string; readyAt: number } | null;
}

export interface AccountState {
  id: string;
  name: string;
  members: string[];
  threshold: number;
  largeThreshold: number;
  balance: bigint;
  dailyLimit: bigint | null;
  spentToday: bigint;
}

export interface OrgState {
  ledger: number;
  badges: BadgeState[];
  accounts: AccountState[];
}

const sym = (s: string) => xdr.ScVal.scvSymbol(s);
const dataKey = (contract: string, key: xdr.ScVal) =>
  xdr.LedgerKey.contractData(
    new xdr.LedgerKeyContractData({
      contract: new Address(contract).toScAddress(),
      key,
      durability: xdr.ContractDataDurability.persistent,
    }),
  );
const instanceKey = (contract: string) => dataKey(contract, xdr.ScVal.scvLedgerKeyContractInstance());
const entryKey = (contract: string, name: string, about: string) =>
  dataKey(contract, xdr.ScVal.scvVec([sym(name), new Address(about).toScVal()]));

export async function readOrg(ids: OrgIds): Promise<OrgState> {
  const keys = [
    ...ids.badges.map((b) => instanceKey(b.id)),
    ...ids.accounts.map((a) => instanceKey(a.id)),
    ...ids.accounts.map((a) => entryKey(a.id, 'Spent', ids.xlm)),
    ...ids.accounts.map((a) => entryKey(ids.xlm, 'Balance', a.id)),
  ];
  const res = await server.getLedgerEntries(...keys);
  const found = new Map(res.entries.map((e) => [e.key.toXDR('base64'), e.val]));
  const value = (key: xdr.LedgerKey): xdr.ScVal | null => {
    const v = found.get(key.toXDR('base64'));
    return v?.type === 'contractData' ? v.contractData.val : null;
  };
  const instance = (contract: string) => {
    const v = value(instanceKey(contract));
    if (v?.type !== 'scvContractInstance') throw new Error(`${contract} is not on Testnet (expired or reset)`);
    return v.instance;
  };
  /** Instance storage as { "Members": …, "Limit,C…": … }. */
  const storage = (contract: string): Record<string, unknown> =>
    Object.fromEntries((instance(contract).storage ?? []).map((e) => [String(scValToNative(e.key)), scValToNative(e.val)]));

  const badges = ids.badges.map((b): BadgeState => {
    const s = storage(b.id);
    const info = s.Info as { org: string; key: string; label: string; revoked: boolean; key_version: number };
    const p = s.Pending as { new_key: string; ready_at: bigint } | undefined;
    return {
      id: b.id,
      name: b.name,
      label: info.label,
      org: info.org,
      key: info.key,
      keyVersion: info.key_version,
      revoked: info.revoked,
      ownCode: instance(b.id).executable.type === 'contractExecutableWasm',
      recoveryDelay: Number(s.Delay ?? 0),
      pending: p ? { newKey: p.new_key, readyAt: Number(p.ready_at) } : null,
    };
  });

  const today = BigInt(Math.floor(Date.now() / 86_400_000));
  const accounts = ids.accounts.map((a): AccountState => {
    const s = storage(a.id);
    const policy = s.Policy as { threshold: number; large_threshold: number };
    const spentVal = value(entryKey(a.id, 'Spent', ids.xlm));
    const spent = spentVal && (scValToNative(spentVal) as { day: bigint; spent: bigint });
    const balanceVal = value(entryKey(ids.xlm, 'Balance', a.id));
    const limit = s[`Limit,${ids.xlm}`] as bigint | undefined;
    return {
      id: a.id,
      name: a.name,
      members: s.Members as string[],
      threshold: policy.threshold,
      largeThreshold: policy.large_threshold,
      balance: balanceVal ? (scValToNative(balanceVal) as { amount: bigint }).amount : 0n,
      dailyLimit: limit ?? null,
      spentToday: spent && spent.day === today ? spent.spent : 0n,
    };
  });
  return { ledger: res.latestLedger, badges, accounts };
}
