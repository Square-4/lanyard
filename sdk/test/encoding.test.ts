import assert from 'node:assert/strict';
import { createSign, generateKeyPairSync } from 'node:crypto';
import { test } from 'node:test';
import { decodeRefusal, derToRaw, fromBase64url, toBase64url, toStroops } from '../src/index.ts';

test('amounts in XLM become whole stroops', () => {
  assert.equal(toStroops(25), 250_000_000n);
  assert.equal(toStroops(0.1 + 0.2), 3_000_000n);
  assert.equal(toStroops(0.0000001), 1n);
});

test('base64url survives a round trip and needs no escaping in a link', () => {
  for (let n = 0; n < 70; n++) {
    const b = Uint8Array.from({ length: n }, (_, i) => (i * 37 + n * 11 + 250) & 255);
    const text = toBase64url(b);
    assert.match(text, /^[\w-]*$/);
    assert.deepEqual(fromBase64url(text), b);
  }
});

test("a device's DER signature becomes 64 bytes with a low s", () => {
  const half = 0x7fffffff800000007fffffffffffffffde737d56d38bcf4279dce5617e3192a8n;
  const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  // Enough to meet short r and s values as well as high ones.
  for (let i = 0; i < 300; i++) {
    const raw = derToRaw(new Uint8Array(createSign('SHA256').update(String(i)).sign(privateKey)));
    assert.equal(raw.length, 64);
    assert.ok(BigInt('0x' + Buffer.from(raw.slice(32)).toString('hex')) <= half);
  }
  assert.throws(() => derToRaw(new Uint8Array(70)), /not a DER signature/);
});

test("a refusal names the badge's error before the account's", () => {
  assert.equal(decodeRefusal('Error(Contract, #3)').reason, 'NotEnoughSigners');
  assert.equal(decodeRefusal('Error(Contract, #3) … Error(Contract, #101)').reason, 'Revoked');
  assert.equal(decodeRefusal('Error(Contract, #77)').reason, 'Error(Contract, #77)');
  assert.equal(decodeRefusal('HostError: Error(Auth, ExistingValue)').reason, 'AlreadyUsed');
});
