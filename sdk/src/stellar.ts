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

/** A passkey: an account contract, and a device that signs for it. */
export interface Passkey {
  address: string;
  /** Sign a 32-byte payload; resolves to the contract's `Signature` value. */
  sign(payload: Uint8Array): Promise<xdr.ScVal>;
}
/** What a badge forwards to: a plain Stellar key or a passkey. */
export type Key = Keypair | Passkey;
export const keyAddress = (k: Key): string => (k instanceof Keypair ? k.publicKey() : k.address);

/** One approval: a badge, and the key that signs under it. */
export interface Signer {
  badge: string;
  key: Key;
}

/** Who approves for one address that the call needs authorization from. */
export type Approval =
  /** A Lanyard team account: these badges approve, each through its person's key. */
  | { kind: 'team'; account: string; badges: Signer[] }
  /** A badge approving for itself (rotate): its current key signs. */
  | { kind: 'badge'; badge: string; key: Key }
  /** The key for itself (e.g. the new key in rotate/recover). */
  | { kind: 'key'; key: Key };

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
  21: 'KeyIsABadge',
  101: 'Revoked',
  102: 'NoKey',
  103: 'WrongKey',
  104: 'SameKey',
  105: 'RecoveryPending',
  106: 'NoRecovery',
  107: 'TooEarly',
  108: 'BadDelay',
  201: 'NotVerified',
  202: 'WrongChallenge',
  203: 'BadAuthData',
};

/** The transaction's hash, or an error if it was refused. */
export function must(r: Sent | Refused, what: string): string {
  if (!r.ok) throw new Error(`${what} failed: ${r.reason}\n${r.detail}`);
  return r.hash;
}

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
        : /Auth, ExistingValue/.test(text)
          ? 'AlreadyUsed'
          : 'Failed';
  return { ok: false, reason, code, detail: text.slice(0, 600) };
}

function credAddress(entry: xdr.SorobanAuthorizationEntry): string | null {
  const c = entry.credentials;
  if (c.type === 'sorobanCredentialsAddress') return Address.fromScAddress(c.address.address).toString();
  if (c.type === 'sorobanCredentialsAddressV2') return Address.fromScAddress(c.addressV2.address).toString();
  return null; // source-account credentials: covered by the tx signature
}

/** Put `key`'s signature on its node of the entry. */
export function signAs(entry: xdr.SorobanAuthorizationEntry, key: Key, validUntil: number) {
  const signer =
    key instanceof Keypair ? key : async (_: unknown, payload: Uint8Array) => ({ signatureScVal: await key.sign(payload) });
  return authorizeEntry(entry, signer, validUntil, PASSPHRASE, keyAddress(key));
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
      x.kind === 'team' ? x.account === who : x.kind === 'badge' ? x.badge === who : keyAddress(x.key) === who,
    );
    if (!a) throw new Error(`no approval given for ${who}`);
    if (a.kind === 'key') {
      out.push(await signAs(entry, a.key, validUntil));
    } else if (a.kind === 'badge') {
      out.push(await signThroughBadge(entry, a, validUntil));
    } else {
      out.push(await signThroughBadges(entry, a.badges, validUntil));
    }
  }
  return out;
}

/** An unsigned auth entry: `address` approves this one contract call. Usually
 *  simulation writes these; accounts that ask for more inside their own check
 *  need some built by hand. */
export function buildAuthEntry(address: string, call: xdr.InvokeContractArgs): xdr.SorobanAuthorizationEntry {
  const [high, low] = crypto.getRandomValues(new Uint32Array(2));
  return new xdr.SorobanAuthorizationEntry({
    credentials: xdr.SorobanCredentials.sorobanCredentialsAddressV2(
      new xdr.SorobanAddressCredentials({
        address: new Address(address).toScAddress(),
        nonce: xdr.Int64((BigInt(high >>> 1) << 32n) | BigInt(low)),
        signatureExpirationLedger: 0,
        signature: xdr.ScVal.scvVoid(),
      }),
    ),
    rootInvocation: new xdr.SorobanAuthorizedInvocation({
      function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(call),
      subInvocations: [],
    }),
  });
}

/** badge -> key, for something the badge itself is asked to approve. */
export function signThroughBadge(entry: xdr.SorobanAuthorizationEntry, { key }: Signer, validUntil: number) {
  const delegates = [{ address: keyAddress(key) }];
  return signAs(buildWithDelegatesEntry({ entry, validUntilLedgerSeq: validUntil, delegates }), key, validUntil);
}

/** account -> [badge -> key]. Only the keys sign; badges and the account carry
 *  no signature of their own and check the tree in __check_auth. */
export async function signThroughBadges(entry: xdr.SorobanAuthorizationEntry, badges: Signer[], validUntil: number) {
  let e = buildWithDelegatesEntry({
    entry,
    validUntilLedgerSeq: validUntil,
    delegates: badges.map((b) => ({ address: b.badge, nestedDelegates: [{ address: keyAddress(b.key) }] })),
  });
  for (const b of badges) e = await signAs(e, b.key, validUntil);
  return e;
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
  // Only the simulation comes before the signing: a passkey prompt has to
  // follow the tap that asked for it, and Safari is strict about how soon.
  const sim = await server.simulateTransaction(build(new Account(payer.publicKey(), '0'), op));
  if (rpc.Api.isSimulationError(sim)) return decodeRefusal(sim.error, sim.events);
  const entries = sim.result?.auth ?? [];
  if (!entries.some((e) => credAddress(e)))
    return finish(payer, rpc.assembleTransaction(build(await account(payer), op), sim).build());

  const signed = await signEntries(entries, approvals, sim.latestLedger + 120);
  const body = op.body;
  if (body.type !== 'invokeHostFunction') throw new Error('not a contract call');
  return submitSigned(payer, body.invokeHostFunctionOp.hostFunction, signed);
}

/** Submit a call whose auth entries are already signed. The first simulation
 *  (without them) only records what needs signing and never runs __check_auth;
 *  this one runs the real checks, and finds out what storage they touch. */
export async function submitSigned(
  payer: Keypair,
  func: xdr.HostFunction,
  auth: xdr.SorobanAuthorizationEntry[],
): Promise<Sent | Refused> {
  const op = Operation.invokeHostFunction({ func, auth });
  const tx = build(await account(payer), op);
  const sim = await server.simulateTransaction(tx);
  if (rpc.Api.isSimulationError(sim)) return decodeRefusal(sim.error, sim.events);
  return finish(payer, rpc.assembleTransaction(tx, sim).build());
}

const account = async (key: Keypair) => server.getAccount(key.publicKey());

const build = (source: Account, op: xdr.Operation) =>
  new TransactionBuilder(source, { fee: BASE_FEE, networkPassphrase: PASSPHRASE }).addOperation(op).setTimeout(120).build();

async function finish(payer: Keypair, tx: Transaction): Promise<Sent> {
  tx.sign(payer);
  const sent = await send(tx);
  // The contracts have said yes in simulation by now, so a failure is trouble
  // with the network or the transaction, never a refusal: throw.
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

/** The transaction of `ledger` in which this contract emitted an event. */
export async function txInLedger(contractId: string, ledger: number): Promise<string | undefined> {
  const { events } = await server.getEvents({
    startLedger: ledger,
    endLedger: ledger + 1,
    filters: [{ type: 'contract', contractIds: [contractId] }],
    limit: 100,
  });
  return events.at(-1)?.txHash;
}

export async function friendbot(pub: string): Promise<void> {
  const r = await fetch(`https://friendbot.stellar.org/?addr=${pub}`);
  if (!r.ok && !(await r.text()).includes('createAccountAlreadyExist')) throw new Error(`friendbot ${r.status}`);
  // The RPC server can be a ledger behind the one Friendbot used.
  for (let i = 0; i < 10; i++) {
    if (await server.getAccount(pub).then(() => true, () => false)) return;
    await sleep(1000);
  }
}

export const explorerTx = (h: string) => `https://stellar.expert/explorer/testnet/tx/${h}`;
export const explorerContract = (c: string) => `https://stellar.expert/explorer/testnet/contract/${c}`;
export const explorerAccount = (g: string) => `https://stellar.expert/explorer/testnet/account/${g}`;
