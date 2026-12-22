// The browser half of passkeys: ask this device for one, and to sign with it.
import { type Passkey, derToRaw, fromBase64url, passkeySignature, toBase64url } from 'lanyard-sdk';

const random = () => crypto.getRandomValues(new Uint8Array(32));

export const canUsePasskeys = () => 'PublicKeyCredential' in window && isSecureContext;

/** Ask the device for a new passkey. It stays on the device (or in the
 *  person's own password manager); we get an id and the public key. */
export async function createPasskey(label: string): Promise<{ id: string; publicKey: Uint8Array }> {
  const credential = (await navigator.credentials.create({
    publicKey: {
      challenge: random(),
      rp: { name: 'Lanyard' },
      user: { id: random(), name: `${label}, Lanyard on Testnet`, displayName: label },
      pubKeyCredParams: [{ type: 'public-key', alg: -7 }], // P-256, the curve the contract checks
      authenticatorSelection: { userVerification: 'required', residentKey: 'preferred' },
    },
  })) as PublicKeyCredential | null;
  if (!credential) throw new Error('no passkey was made');
  const spki = (credential.response as AuthenticatorAttestationResponse).getPublicKey();
  // The key comes wrapped in a DER header; the point is its last 65 bytes.
  const publicKey = new Uint8Array(spki ?? []).slice(-65);
  if (publicKey.length !== 65 || publicKey[0] !== 4) throw new Error('this device made a kind of passkey Stellar can not check');
  return { id: toBase64url(new Uint8Array(credential.rawId)), publicKey };
}

/** A passkey account that asks this device each time it has to sign. */
export function devicePasskey(address: string, id: string): Passkey {
  return {
    address,
    async sign(payload) {
      const credential = (await navigator.credentials.get({
        publicKey: {
          challenge: payload as Uint8Array<ArrayBuffer>,
          allowCredentials: [{ type: 'public-key', id: fromBase64url(id) as Uint8Array<ArrayBuffer> }],
          userVerification: 'required',
        },
      })) as PublicKeyCredential | null;
      if (!credential) throw new Error('nothing was signed');
      const r = credential.response as AuthenticatorAssertionResponse;
      const [authData, clientData, der] = [r.authenticatorData, r.clientDataJSON, r.signature].map((b) => new Uint8Array(b));
      return passkeySignature(authData, clientData, derToRaw(der));
    },
  };
}
