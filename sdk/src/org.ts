// A Lanyard org on Testnet: four people with a badge each, an admin account,
// and two team accounts with money in them. `Org.create` deploys a fresh one;
// the methods are the things people do with it. The CLI demo and the live
// page both run on this file.
import { Address, Asset, BASE_FEE, Keypair, Operation, TransactionBuilder, nativeToScVal, xdr } from '@stellar/stellar-sdk';
import {
  type Approval,
  PASSPHRASE,
  type Refused,
  type Sent,
  friendbot,
  invoke,
  predictContractId,
  read,
  send,
  server,
  sleep,
  submitOp,
  waitFor,
} from './stellar.ts';
import { readOrg } from './state.ts';

export const XLM = Asset.native().contractId(PASSPHRASE);
export const NAMES = ['alice', 'bob', 'carol', 'dave'] as const;
export type Name = (typeof NAMES)[number];
export type AccountName = 'admin' | 'ops' | 'payroll';

export const LABELS: Record<Name, string> = {
  alice: 'Alice (finance)',
  bob: 'Bob (engineering)',
  carol: 'Carol (CEO)',
  dave: 'Dave (ops)',
};

export interface Person {
  badge: string;
  /** The phone (key) the person holds today. */
  key: Keypair;
  /** Earlier phones, newest first: lost, stolen or replaced. */
  oldKeys: Keypair[];
  /** The new phone, while a recovery to it is under way. */
  nextKey?: Keypair;
}

/** One approval: a badge, and the key that signs under it. */
export interface Signer {
  badge: string;
  key: Keypair;
}

export interface WasmHashes {
  badge: string;
  teamAccount: string;
}

export interface OrgData {
  createdAt: string;
  wasmHashes: WasmHashes;
  payer: Keypair;
  vendor: Keypair;
  people: Record<Name, Person>;
  accounts: Record<AccountName, string>;
  /** Funded G accounts, ready to be someone's next phone. */
  spares: Keypair[];
  setupTx: Record<string, string>;
}

const addr = (a: string) => new Address(a).toScVal();
const u32 = (n: number) => nativeToScVal(n, { type: 'u32' });
const u64 = (n: number) => nativeToScVal(n, { type: 'u64' });
const i128 = (n: bigint) => nativeToScVal(n, { type: 'i128' });
const bytes = (b: Uint8Array) => nativeToScVal(b, { type: 'bytes' });
const str = (s: string) => nativeToScVal(s, { type: 'string' });
const vec = (v: xdr.ScVal[]) => xdr.ScVal.scvVec(v);
const salt = () => crypto.getRandomValues(new Uint8Array(32));
const fromHex = (h: string) => Uint8Array.from(h.match(/../g) ?? [], (b) => parseInt(b, 16));

export const toStroops = (xlm: number) => BigInt(Math.round(xlm * 1e7));

function must(r: Sent | Refused, what: string): string {
  if (!r.ok) throw new Error(`${what} failed: ${r.reason}\n${r.detail}`);
  return r.hash;
}

async function sha256(code: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', code as Uint8Array<ArrayBuffer>);
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
}

async function isCodeLive(hash: string): Promise<boolean> {
  const key = xdr.LedgerKey.contractCode(new xdr.LedgerKeyContractCode({ hash: fromHex(hash) }));
  const { entries, latestLedger } = await server.getLedgerEntries(key);
  return (entries[0]?.liveUntilLedgerSeq ?? 0) > latestLedger;
}

/** Create and fund several G accounts in one transaction. */
async function createAccounts(payer: Keypair, keys: { key: Keypair; xlm: string }[]): Promise<string> {
  const source = await server.getAccount(payer.publicKey());
  const b = new TransactionBuilder(source, { fee: String(Number(BASE_FEE) * 10), networkPassphrase: PASSPHRASE });
  for (const k of keys) b.addOperation(Operation.createAccount({ destination: k.key.publicKey(), startingBalance: k.xlm }));
  const tx = b.setTimeout(120).build();
  tx.sign(payer);
  const sent = await send(tx);
  if (sent.status !== 'PENDING') throw new Error(`creating accounts failed: ${sent.status}`);
  const done = await waitFor(sent.hash);
  if (done.status !== 'SUCCESS') throw new Error(`creating accounts failed: ${done.status}`);
  return sent.hash;
}

export interface CreateOptions {
  /** The compiled contracts. Uploaded only if Testnet doesn't have them yet. */
  wasm: { badge: Uint8Array; teamAccount: Uint8Array };
  /** Seconds between starting a recovery and the key change. Keep it short in
   *  a demo; a day or more for a real org. */
  recoveryDelay: number;
  onProgress?: (line: string) => void;
  /** Called with every secret key before anything is funded. */
  onKeys?: (keys: Record<string, string>) => void;
}

export class Org {
  constructor(readonly data: OrgData) {}

  static async create({ wasm, recoveryDelay, onProgress = () => {}, onKeys }: CreateOptions): Promise<Org> {
    const payer = Keypair.random();
    const vendor = Keypair.random();
    const phones = Object.fromEntries(NAMES.map((n) => [n, Keypair.random()])) as Record<Name, Keypair>;
    const spares = NAMES.map(() => Keypair.random());
    onKeys?.({
      payer: payer.secret(),
      vendor: vendor.secret(),
      ...Object.fromEntries(NAMES.map((n) => [n, phones[n].secret()])),
      ...Object.fromEntries(spares.map((k, i) => [`spare${i + 1}`, k.secret()])),
    });
    const setupTx: Record<string, string> = {};

    onProgress('Funding a throwaway account from Friendbot');
    await friendbot(payer.publicKey());

    onProgress("Creating the people's phones (plain Stellar keys) and a vendor to pay");
    // Everyone also pays for deploying one contract below, hence the 25 XLM.
    setupTx.createAccounts = await createAccounts(
      payer,
      [...Object.values(phones), ...spares, vendor].map((key) => ({ key, xlm: '25' })),
    );

    onProgress('Making sure the contract code is on Testnet');
    const hashes: WasmHashes = { badge: await sha256(wasm.badge), teamAccount: await sha256(wasm.teamAccount) };
    for (const name of ['badge', 'teamAccount'] as const) {
      if (await isCodeLive(hashes[name])) continue;
      const r = await submitOp(payer, Operation.uploadContractWasm({ wasm: wasm[name] }));
      setupTx[`upload_${name}`] = must(r, `upload ${name}`);
    }

    // Each contract is deployed from a different G account, so the network can
    // take them in the same ledger instead of one after another.
    const deploy = async (from: Keypair, name: string, wasmHash: string, args: xdr.ScVal[], s = salt()) => {
      const op = Operation.createCustomContract({
        address: new Address(from.publicKey()),
        wasmHash: fromHex(wasmHash),
        salt: s,
        constructorArgs: args,
      });
      setupTx[name] = must(await submitOp(from, op), `deploy ${name}`);
      return predictContractId(from.publicKey(), s);
    };

    // The admin account is the org of every badge and every account, itself
    // included. Its address follows from (deployer, salt), so badges can name
    // it before it exists.
    const adminSalt = salt();
    const admin = predictContractId(phones.alice.publicKey(), adminSalt);

    onProgress('Deploying one badge per person');
    const badgeIds = await Promise.all(
      NAMES.map((n) =>
        deploy(phones[n], `badge_${n}`, hashes.badge, [
          addr(admin),
          addr(phones[n].publicKey()),
          str(LABELS[n]),
          u64(recoveryDelay),
        ]),
      ),
    );
    const badge = Object.fromEntries(NAMES.map((n, i) => [n, badgeIds[i]])) as Record<Name, string>;

    onProgress('Deploying the Admin, Ops and Payroll accounts');
    const members = (...names: Name[]) => vec(names.map((n) => addr(badge[n])));
    // The only code these accounts accept as a badge.
    const badgeCode = bytes(fromHex(hashes.badge));
    const limit = (xlm: number) => vec([vec([addr(XLM), i128(toStroops(xlm))])]);
    const [, ops, payroll] = await Promise.all([
      deploy(
        phones.alice,
        'account_admin',
        hashes.teamAccount,
        [addr(admin), badgeCode, members('alice', 'bob', 'carol'), u32(2), u32(2), vec([])],
        adminSalt,
      ),
      deploy(phones.bob, 'account_ops', hashes.teamAccount, [
        addr(admin),
        badgeCode,
        members('bob', 'dave'),
        u32(1),
        u32(2),
        limit(100),
      ]),
      deploy(phones.carol, 'account_payroll', hashes.teamAccount, [
        addr(admin),
        badgeCode,
        members('alice', 'dave'),
        u32(1),
        u32(2),
        limit(100),
      ]),
    ]);

    onProgress('Putting 600 XLM in Ops and 400 XLM in Payroll');
    const fund = (to: string, xlm: number) =>
      invoke(payer, XLM, 'transfer', [addr(payer.publicKey()), addr(to), i128(toStroops(xlm))]);
    setupTx.fund_ops = must(await fund(ops, 600), 'fund ops');
    setupTx.fund_payroll = must(await fund(payroll, 400), 'fund payroll');

    return new Org({
      createdAt: new Date().toISOString(),
      wasmHashes: hashes,
      payer,
      vendor,
      people: Object.fromEntries(NAMES.map((n) => [n, { badge: badge[n], key: phones[n], oldKeys: [] }])) as unknown as Record<
        Name,
        Person
      >,
      accounts: { admin, ops, payroll },
      spares,
      setupTx,
    });
  }

  /** A person approving with the phone they hold today. */
  signer(name: Name): Signer {
    const p = this.data.people[name];
    return { badge: p.badge, key: p.key };
  }

  /** Someone approving with that person's previous phone. */
  oldPhone(name: Name): Signer {
    const p = this.data.people[name];
    if (!p.oldKeys[0]) throw new Error(`${name} has no old phone`);
    return { badge: p.badge, key: p.oldKeys[0] };
  }

  pay(from: AccountName, approvers: Signer[], xlm: number): Promise<Sent | Refused> {
    const account = this.data.accounts[from];
    const args = [addr(account), addr(this.data.vendor.publicKey()), i128(toStroops(xlm))];
    return invoke(this.data.payer, XLM, 'transfer', args, [{ kind: 'team', account, badges: approvers }]);
  }

  /** The person moves their own badge to a new phone. */
  async rotate(name: Name): Promise<Sent | Refused> {
    const p = this.data.people[name];
    const next = await this.newPhone();
    const r = await invoke(
      this.data.payer,
      p.badge,
      'rotate',
      [addr(next.publicKey())],
      [
        { kind: 'badge', badge: p.badge, key: p.key },
        { kind: 'key', key: next },
      ],
    );
    if (r.ok) this.moveTo(p, next);
    else this.data.spares.push(next);
    return r;
  }

  /** The admins start moving a badge to a new phone. The badge pauses now;
   *  the key changes with `finishRecovery`, after the notice period. */
  async startRecovery(name: Name, admins: Name[]): Promise<Sent | Refused> {
    const p = this.data.people[name];
    const next = await this.newPhone();
    const r = await invoke(
      this.data.payer,
      p.badge,
      'start_recovery',
      [addr(next.publicKey())],
      [this.admins(admins), { kind: 'key', key: next }],
    );
    if (r.ok) p.nextKey = next;
    else this.data.spares.push(next);
    return r;
  }

  /** Complete a recovery. With `wait`, sits out what is left of the notice. */
  async finishRecovery(name: Name, { wait = false } = {}): Promise<Sent | Refused> {
    const p = this.data.people[name];
    for (;;) {
      const r = await invoke(this.data.payer, p.badge, 'finish_recovery', []);
      if (r.ok && p.nextKey) this.moveTo(p, p.nextKey);
      if (r.ok || !wait || r.reason !== 'TooEarly') return r;
      await sleep(3000);
    }
  }

  /** The person refuses a recovery, with the phone they still hold. */
  async cancelRecovery(name: Name): Promise<Sent | Refused> {
    const p = this.data.people[name];
    // The refusal names the recovery it is for, so it can't be reused later.
    const pending = await read<{ ready_at: bigint } | undefined>(p.badge, 'pending_recovery');
    const args = [u64(Number(pending?.ready_at ?? 0n))];
    const r = await invoke(this.data.payer, p.badge, 'cancel_recovery', args, [{ kind: 'badge', badge: p.badge, key: p.key }]);
    if (r.ok) p.nextKey = undefined;
    return r;
  }

  async revoke(name: Name, admins: Name[]): Promise<Sent | Refused> {
    const p = this.data.people[name];
    const r = await invoke(this.data.payer, p.badge, 'revoke', [], [this.admins(admins)]);
    if (r.ok) p.nextKey = undefined;
    return r;
  }

  async addMember(to: AccountName, name: Name, admins: Name[]): Promise<Sent | Refused> {
    // What the contract can't check for itself (see BadgeState.ownCode).
    const id = this.data.people[name].badge;
    const { badges } = await readOrg({ xlm: XLM, badges: [{ name, label: LABELS[name], id }], accounts: [] });
    if (!badges[0].ownCode) throw new Error(`${LABELS[name]}'s badge borrows its code, so it could be swapped: not adding it`);
    return this.changeMember('add_member', to, name, admins);
  }

  removeMember(from: AccountName, name: Name, admins: Name[]): Promise<Sent | Refused> {
    return this.changeMember('remove_member', from, name, admins);
  }

  private changeMember(method: string, account: AccountName, name: Name, admins: Name[]) {
    const args = [addr(this.data.people[name].badge)];
    return invoke(this.data.payer, this.data.accounts[account], method, args, [this.admins(admins)]);
  }

  private admins(names: Name[]): Approval {
    return { kind: 'team', account: this.data.accounts.admin, badges: names.map((n) => this.signer(n)) };
  }

  private async newPhone(): Promise<Keypair> {
    const spare = this.data.spares.pop();
    if (spare) return spare;
    const key = Keypair.random();
    await createAccounts(this.data.payer, [{ key, xlm: '5' }]);
    return key;
  }

  private moveTo(p: Person, next: Keypair) {
    p.oldKeys.unshift(p.key);
    p.key = next;
    p.nextKey = undefined;
  }
}
