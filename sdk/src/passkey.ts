// Passkeys as Stellar keys: contracts/passkey checks what these produce.
// The browser half (navigator.credentials) lives in web/src/webauthn.ts.
import { type Keypair, nativeToScVal, type xdr } from '@stellar/stellar-sdk';
import { deployContract, sha256, uploadOnce } from './deploy.ts';
import { bytes, toBase64url } from './scval.ts';
import type { Passkey } from './stellar.ts';

/** Order of the P-256 curve. */
const N = 0xffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551n;

const toBig = (b: Uint8Array) => b.reduce((n, x) => (n << 8n) | BigInt(x), 0n);
const to32 = (n: bigint) => Uint8Array.from({ length: 32 }, (_, i) => Number((n >> BigInt(8 * (31 - i))) & 0xffn));

/** r and s as 64 bytes, with the low s that Stellar insists on. */
function lowS(r: bigint, s: bigint): Uint8Array {
  return Uint8Array.from([...to32(r), ...to32(s > N / 2n ? N - s : s)]);
}

/** Devices return the signature as DER: 30 len 02 len r 02 len s. */
export function derToRaw(der: Uint8Array): Uint8Array {
  const int = (at: number): [bigint, number] => {
    if (der[at] !== 2) throw new Error('not a DER signature');
    const end = at + 2 + der[at + 1];
    return [toBig(der.slice(at + 2, end)), end];
  };
  const [r, next] = int(2);
  const [s] = int(next);
  return lowS(r, s);
}

/** The passkey contract's `Signature`. */
export function passkeySignature(authenticatorData: Uint8Array, clientDataJson: Uint8Array, signature: Uint8Array): xdr.ScVal {
  const field: ['symbol', 'bytes'] = ['symbol', 'bytes'];
  return nativeToScVal(
    { authenticator_data: authenticatorData, client_data_json: clientDataJson, signature },
    { type: { authenticator_data: field, client_data_json: field, signature: field } },
  );
}

/** Deploy the account for a passkey. `publicKey` is the uncompressed point. */
export async function deployPasskey(payer: Keypair, wasm: Uint8Array, publicKey: Uint8Array, salt?: Uint8Array<ArrayBuffer>) {
  const { hash } = await uploadOnce(payer, wasm);
  return deployContract(payer, hash, [bytes(publicKey)], salt);
}

/** A passkey without a device, for the command-line demo: the same key type
 *  and the same bytes, but nobody's fingerprint. */
export async function softwarePasskey(payer: Keypair, wasm: Uint8Array): Promise<Passkey> {
  const ec = { name: 'ECDSA', namedCurve: 'P-256' };
  const pair = await crypto.subtle.generateKey(ec, false, ['sign', 'verify']);
  const publicKey = new Uint8Array(await crypto.subtle.exportKey('raw', pair.publicKey));
  const { id } = await deployPasskey(payer, wasm, publicKey);
  return {
    address: id,
    async sign(payload) {
      const origin = 'https://lanyard.example';
      const json = JSON.stringify({ type: 'webauthn.get', challenge: toBase64url(payload), origin, crossOrigin: false });
      const clientData = new TextEncoder().encode(json);
      const site = await sha256(new TextEncoder().encode(new URL(origin).hostname));
      const authData = Uint8Array.from([...site, 0x05, 0, 0, 0, 0]); // present + verified, counter 0
      const message = Uint8Array.from([...authData, ...(await sha256(clientData))]);
      const raw = new Uint8Array(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, pair.privateKey, message));
      return passkeySignature(authData, clientData, lowS(toBig(raw.slice(0, 32)), toBig(raw.slice(32))));
    },
  };
}
