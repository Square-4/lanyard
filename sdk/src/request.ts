// A payment that people approve on different devices, one after the other.
//
// The request is a Soroban auth entry: what will be paid, plus the approvals
// so far. What each person signs doesn't depend on who else has signed
// (CAP-71), so it can travel as a link and pick up approvals on the way.
// Whoever holds it can drop approvals or attach worthless ones, which are
// refused when it is sent. They can't change the payment.
import { Account, Address, BASE_FEE, Contract, Keypair, TransactionBuilder, rpc, scValToNative, xdr } from '@stellar/stellar-sdk';
import { toStroops } from './actions.ts';
import { XLM } from './org.ts';
import { addr, fromBase64url, i128, toBase64url } from './scval.ts';
import {
  PASSPHRASE,
  type Refused,
  type Sent,
  type Signer,
  decodeRefusal,
  keyAddress,
  server,
  signAs,
  signThroughBadges,
  submitSigned,
} from './stellar.ts';

/** How long people have to approve: about an hour. */
const VALID_LEDGERS = 720;

export interface PaymentRequest {
  account: string;
  token: string;
  to: string;
  amount: bigint;
  /** Badges that have approved so far. */
  badges: string[];
  /** The last ledger in which it can be used. */
  validUntil: number;
}

/** Ask for a payment of XLM, with the approvals already at hand. */
export async function requestPayment(account: string, to: string, xlm: number, approvals: Signer[]): Promise<string> {
  const call = new Contract(XLM).call('transfer', addr(account), addr(to), i128(toStroops(xlm)));
  const source = new Account(Keypair.random().publicKey(), '0');
  const tx = new TransactionBuilder(source, { fee: BASE_FEE, networkPassphrase: PASSPHRASE })
    .addOperation(call)
    .setTimeout(120)
    .build();
  const sim = await server.simulateTransaction(tx);
  if (rpc.Api.isSimulationError(sim))
    throw new Error(`can't ask for this payment: ${decodeRefusal(sim.error, sim.events).reason}`);
  const entry = await signThroughBadges(sim.result!.auth[0], approvals, sim.latestLedger + VALID_LEDGERS);
  return toBase64url(entry.toXDR());
}

function decode(request: string) {
  try {
    return xdr.SorobanAuthorizationEntry.fromXDR(fromBase64url(request));
  } catch {
    throw new Error('this request is damaged or incomplete, copy the whole link');
  }
}

function parse(request: string) {
  const entry = decode(request);
  const { credentials, rootInvocation } = entry;
  if (credentials.type !== 'sorobanCredentialsAddressWithDelegates') throw new Error('not a payment request');
  const { function: fn, subInvocations } = rootInvocation;
  if (fn.type !== 'sorobanAuthorizedFunctionTypeContractFn' || subInvocations.length > 0)
    throw new Error('not a payment request');
  return { entry, call: fn.contractFn, ...credentials.addressWithDelegates };
}

/** What a request asks for, read from the very bytes that get signed. Throws
 *  on anything but a plain payment from the account that is asked to approve. */
export function readRequest(request: string): PaymentRequest {
  const { call, addressCredentials, delegates } = parse(request);
  const account = Address.fromScAddress(addressCredentials.address).toString();
  const args = call.args.map((a) => scValToNative(a));
  const isPayment = String(call.functionName) === 'transfer' && args.length === 3 && args[0] === account;
  if (!isPayment || typeof args[1] !== 'string' || typeof args[2] !== 'bigint') throw new Error('not a payment request');
  return {
    account,
    token: Address.fromScAddress(call.contractAddress).toString(),
    to: args[1],
    amount: args[2],
    badges: delegates.map((d) => Address.fromScAddress(d.address).toString()),
    validUntil: addressCredentials.signatureExpirationLedger,
  };
}

/** The ledger in which the payment went through, or null. The network
 *  remembers every nonce it has used until the request would have expired. */
export async function paidIn(request: string): Promise<number | null> {
  const { address, nonce } = parse(request).addressCredentials;
  const key = xdr.LedgerKey.contractData(
    new xdr.LedgerKeyContractData({
      contract: address,
      key: xdr.ScVal.scvLedgerKeyNonce(new xdr.ScNonceKey({ nonce })),
      durability: xdr.ContractDataDurability.temporary,
    }),
  );
  return (await server.getLedgerEntries(key)).entries[0]?.lastModifiedLedgerSeq ?? null;
}

/** Add one person's approval. */
export async function approveRequest(request: string, { badge, key }: Signer): Promise<string> {
  const { entry, addressCredentials, delegates } = parse(request);
  const mine = new xdr.SorobanDelegateSignature({
    address: new Address(badge).toScAddress(),
    signature: xdr.ScVal.scvVoid(),
    nestedDelegates: [
      new xdr.SorobanDelegateSignature({
        address: new Address(keyAddress(key)).toScAddress(),
        signature: xdr.ScVal.scvVoid(),
        nestedDelegates: [],
      }),
    ],
  });
  const others = delegates.filter((d) => Address.fromScAddress(d.address).toString() !== badge);
  // CAP-71 wants delegates in the order of their encoded addresses.
  const hex = (d: xdr.SorobanDelegateSignature) => d.address.toXDR('hex');
  const all = [...others, mine].sort((a, b) => (hex(a) < hex(b) ? -1 : 1));
  const withMine = new xdr.SorobanAuthorizationEntry({
    rootInvocation: entry.rootInvocation,
    credentials: xdr.SorobanCredentials.sorobanCredentialsAddressWithDelegates(
      new xdr.SorobanAddressCredentialsWithDelegates({ addressCredentials, delegates: all }),
    ),
  });
  const signed = await signAs(withMine, key, addressCredentials.signatureExpirationLedger);
  return toBase64url(signed.toXDR());
}

/** Send the payment. Refused with `NotEnoughSigners` while it needs more. */
export function submitRequest(payer: Keypair, request: string): Promise<Sent | Refused> {
  const { entry, call } = parse(request);
  return submitSigned(payer, xdr.HostFunction.hostFunctionTypeInvokeContract(call), [entry]);
}
