// Contract argument values.
import { Address, nativeToScVal, xdr } from '@stellar/stellar-sdk';

export const addr = (a: string) => new Address(a).toScVal();
export const u32 = (n: number) => nativeToScVal(n, { type: 'u32' });
export const u64 = (n: number) => nativeToScVal(n, { type: 'u64' });
export const i128 = (n: bigint) => nativeToScVal(n, { type: 'i128' });
export const bytes = (b: Uint8Array) => nativeToScVal(b, { type: 'bytes' });
export const str = (s: string) => nativeToScVal(s, { type: 'string' });
export const vec = (v: xdr.ScVal[]) => xdr.ScVal.scvVec(v);

export const toHex = (b: Uint8Array) => Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');
export const fromHex = (h: string) => Uint8Array.from(h.match(/../g) ?? [], (b) => parseInt(b, 16));

export function toBase64url(b: Uint8Array): string {
  return btoa(String.fromCharCode(...b))
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');
}
export function fromBase64url(s: string): Uint8Array {
  return Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0));
}
