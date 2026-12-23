import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Keypair } from '@stellar/stellar-sdk';
import { type AccountRecord, checkKey, review } from '../src/index.ts';

const key = () => Keypair.random().publicKey();
const dave = key();

function account(weights: Record<string, number>, med: number, high: number, id = key()): AccountRecord {
  const signers = Object.entries(weights).map(([k, weight]) => ({ key: k, weight, type: 'ed25519_public_key' }));
  return { id, paging_token: id, thresholds: { med_threshold: med, high_threshold: high }, signers };
}

test('one of three, two needed: can not pay alone, and the others can remove it', () => {
  const h = review(dave, account({ [dave]: 1, [key()]: 1, [key()]: 1 }, 2, 2))!;
  assert.equal(h.paysAlone, false);
  assert.equal(h.stuck, false);
  assert.deepEqual([h.others, h.othersWeight], [2, 2]);
});

test('two of two: without Dave, the other one can not even remove him', () => {
  assert.equal(review(dave, account({ [dave]: 1, [key()]: 1 }, 2, 2))!.stuck, true);
});

test('enough weight for a payment means it can pay alone', () => {
  assert.equal(review(dave, account({ [dave]: 2, [key()]: 1 }, 2, 3))!.paysAlone, true);
});

test('a threshold of 0 still takes one signature', () => {
  const h = review(dave, account({ [dave]: 1 }, 0, 0))!;
  assert.deepEqual([h.toPay, h.paysAlone, h.stuck], [1, true, true]);
});

test("the key's own account and disabled signers are not shared accounts", () => {
  assert.equal(review(dave, account({ [dave]: 1, [key()]: 1 }, 1, 1, dave)), null);
  assert.equal(review(dave, account({ [dave]: 0, [key()]: 1 }, 1, 1)), null);
});

test('a hash or a pre-signed transaction is not another person', () => {
  const a = account({ [dave]: 1 }, 1, 1);
  a.signers.push({ key: 'X…', weight: 5, type: 'sha256_hash' });
  assert.deepEqual([review(dave, a)!.others, review(dave, a)!.stuck], [0, true]);
});

test('a secret key is turned away before anything is sent', async (t) => {
  const fetched = t.mock.method(globalThis, 'fetch', async () => new Response('{}'));
  await assert.rejects(checkKey(Keypair.random().secret()), /secret key/);
  await assert.rejects(checkKey(Keypair.random().secret().slice(0, -1)), /secret key/);
  await assert.rejects(checkKey('hello'), /Not a public key/);
  assert.equal(fetched.mock.callCount(), 0);
});

test('it reads every page, and stops at a thousand accounts', async (t) => {
  let pages = 2;
  const one = account({ [dave]: 1, [key()]: 1 }, 2, 2);
  const fetched = t.mock.method(globalThis, 'fetch', async () => {
    pages--;
    return Response.json({ _embedded: { records: Array(pages > 0 ? 200 : 3).fill(one) } });
  });
  const two = await checkKey(dave);
  assert.deepEqual([two.shared.length, two.more, fetched.mock.callCount()], [203, false, 2]);
  pages = 100;
  const many = await checkKey(dave);
  assert.deepEqual([many.shared.length, many.more], [1000, true]);
});
