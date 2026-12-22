// What a phone needs to act for one badge, and the links it gets sent.
// Everything travels after the # of a URL, which browsers never send anywhere.
import { Keypair } from '@stellar/stellar-sdk';
import { type AccountName, NAMES, type Name, type Org, type Signer } from 'lanyard-sdk';
import { devicePasskey } from './webauthn';

export interface Invite {
  name: Name;
  badge: string;
  accounts: Record<AccountName, string>;
  vendor: string;
  /** Secret of the badge's key until now. Joining replaces that key, so the
   *  link works once. */
  secret: string;
}

/** The badge this browser holds. The passkey itself is not here: the device
 *  keeps it, and only signs after a fingerprint, face or PIN. */
export interface MyBadge extends Omit<Invite, 'secret'> {
  passkey: { address: string; id: string };
  /** A throwaway Testnet account that pays this phone's network fees. It has
   *  no say over the badge. */
  payer: string;
}

const link = (hash: string) => `${location.origin}${location.pathname}#${hash}`;
export const approveLink = (request: string) => link(`approve=${request}`);

export function inviteLink(org: Org, name: Name): string {
  const { people, accounts, vendor } = org.data;
  const { badge, key } = people[name];
  if (!(key instanceof Keypair)) throw new Error(`${name}'s badge is already on another device`);
  return link(
    `join=${[name, badge, accounts.admin, accounts.ops, accounts.payroll, vendor.publicKey(), key.secret()].join('.')}`,
  );
}

export function readInvite(text: string): Invite {
  const [name, badge, admin, ops, payroll, vendor, secret] = text.split('.');
  try {
    if (!NAMES.includes(name as Name)) throw new Error('nobody by that name');
    Keypair.fromSecret(secret);
  } catch {
    throw new Error('This invitation is damaged or incomplete. Copy the whole link.');
  }
  return { name: name as Name, badge, accounts: { admin, ops, payroll }, vendor, secret };
}

const read = (slot: string): MyBadge | null => JSON.parse(localStorage.getItem(slot) ?? 'null');
const STORE = 'lanyard-badge';
export const loadBadge = () => read(STORE);
export const forgetBadge = () => localStorage.removeItem(STORE);
export function saveBadge(b: MyBadge) {
  localStorage.setItem(STORE, JSON.stringify(b));
  localStorage.removeItem(JOINING);
}

/** Kept from before the badge moves until it has: if the phone loses its
 *  connection in between, the badge may already be on this passkey. */
const JOINING = 'lanyard-joining';
export const loadJoining = () => read(JOINING);
export const saveJoining = (b: MyBadge) => localStorage.setItem(JOINING, JSON.stringify(b));

export const signerOf = (b: MyBadge): Signer => ({ badge: b.badge, key: devicePasskey(b.passkey.address, b.passkey.id) });
export const payerOf = (b: MyBadge) => Keypair.fromSecret(b.payer);
