// Payment requests travel between devices as links. These check what the link
// says and what it lets people change, without a network.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Contract, Keypair, StrKey, type xdr } from '@stellar/stellar-sdk';
import { type Signer, XLM, approveRequest, buildAuthEntry, readRequest, signThroughBadges, toBase64url } from '../src/index.ts';
import { addr, i128 } from '../src/scval.ts';

const contract = () => StrKey.encodeContract(Keypair.random().rawPublicKey());
const person = (): Signer => ({ badge: contract(), key: Keypair.random() });
const ops = contract();
const vendor = Keypair.random().publicKey();

async function request(args: xdr.ScVal[], approvals: Signer[] = [], fn = 'transfer') {
  const op = new Contract(XLM).call(fn, ...args);
  if (op.body.type !== 'invokeHostFunction') throw new Error('unexpected');
  const func = op.body.invokeHostFunctionOp.hostFunction;
  if (func.type !== 'hostFunctionTypeInvokeContract') throw new Error('unexpected');
  const entry = await signThroughBadges(buildAuthEntry(ops, func.invokeContract), approvals, 1000);
  return toBase64url(entry.toXDR());
}
const payment = (approvals?: Signer[]) => request([addr(ops), addr(vendor), i128(1_500_000_000n)], approvals);

test('a request says what will be paid, by whom, and who approved', async () => {
  const dave = person();
  const r = readRequest(await payment([dave]));
  assert.deepEqual(r, {
    account: ops,
    token: XLM,
    to: vendor,
    amount: 1_500_000_000n,
    badges: [dave.badge],
    validUntil: 1000,
  });
});

test('approvals can be added in any order, with the same result', async () => {
  const [bob, dave] = [person(), person()];
  const asked = await payment();
  const bobFirst = await approveRequest(await approveRequest(asked, bob), dave);
  const daveFirst = await approveRequest(await approveRequest(asked, dave), bob);
  assert.equal(bobFirst, daveFirst);
  assert.deepEqual(new Set(readRequest(bobFirst).badges), new Set([bob.badge, dave.badge]));
});

test('approving twice counts once', async () => {
  const bob = person();
  const once = await approveRequest(await payment(), bob);
  assert.equal(await approveRequest(once, bob), once);
});

test('approving changes nothing about the payment', async () => {
  const before = readRequest(await payment());
  const after = readRequest(await approveRequest(await payment(), person()));
  assert.deepEqual({ ...after, badges: [] }, before);
});

test('anything that is not a plain payment from that account is not shown as one', async () => {
  const amount = i128(5n);
  await assert.rejects(async () => readRequest(await request([addr(contract()), addr(vendor), amount])), /not a payment request/);
  await assert.rejects(async () => readRequest(await request([addr(ops), addr(vendor), amount], [], 'approve')), /not a payment/);
  await assert.rejects(async () => readRequest(await request([addr(ops), addr(vendor)])), /not a payment request/);
});

test('a damaged link says so', async () => {
  const whole = await payment();
  assert.throws(() => readRequest(whole.slice(0, -20)), /damaged or incomplete/);
  assert.throws(() => readRequest('hello'), /damaged or incomplete/);
});
