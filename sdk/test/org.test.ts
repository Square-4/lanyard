// Which phone is whose, when the network's answer and ours differ.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Keypair } from '@stellar/stellar-sdk';
import { Org, type OrgData, type Person } from '../src/index.ts';

const orgWith = (bob: Person) => new Org({ people: { bob } } as unknown as OrgData);

test('a move whose answer got lost is still found', () => {
  const [old, next] = [Keypair.random(), Keypair.random()];
  const org = orgWith({ badge: 'C', key: old, oldKeys: [], nextKey: next });
  assert.equal(org.noticeKey('bob', next.publicKey()), true);
  assert.equal(org.signer('bob').key, next);
  assert.equal(org.oldPhone('bob').key, old);
  assert.equal(org.isElsewhere('bob'), false);
});

test('a node that is behind does not bring an old phone back', () => {
  const [old, now] = [Keypair.random(), Keypair.random()];
  const org = orgWith({ badge: 'C', key: now, oldKeys: [old] });
  assert.equal(org.noticeKey('bob', old.publicKey()), false);
  assert.equal(org.signer('bob').key, now);
});

test("a key nobody here holds is on the person's own phone", async () => {
  const org = orgWith({ badge: 'C', key: Keypair.random(), oldKeys: [] });
  assert.equal(org.noticeKey('bob', Keypair.random().publicKey()), true);
  assert.equal(org.isElsewhere('bob'), true);
});
