// Which classic accounts on Stellar's main network does a key still sign for?
// Read only, from Horizon's public index of signers. Nothing here touches
// Lanyard's own contracts: it is the question they exist to answer.
import { StrKey } from '@stellar/stellar-sdk';

export const HORIZON_URL = 'https://horizon.stellar.org';
const PAGE = 200;
/** Wallet services co-sign for thousands of accounts. Stop at this many. */
const MAX_PAGES = 5;

/** The part of a Horizon account record that this reads. */
export interface AccountRecord {
  id: string;
  paging_token: string;
  thresholds: { med_threshold: number; high_threshold: number };
  signers: { key: string; weight: number; type: string }[];
}

/** One shared account that accepts the key. */
export interface Holding {
  account: string;
  /** The key's weight, and the weight a payment needs. */
  weight: number;
  toPay: number;
  /** The key can pay from this account without anyone else. */
  paysAlone: boolean;
  /** Everyone else who can sign: how many, and their weight together. */
  others: number;
  othersWeight: number;
  /** The weight it takes to change the signers. */
  toEdit: number;
  /** The others can't take this key off: they don't reach `toEdit`. */
  stuck: boolean;
}

export interface KeyReport {
  key: string;
  /** Accounts other than the key's own. */
  shared: Holding[];
  /** The search stopped early: there are more than these. */
  more: boolean;
}

/** What `key` can do on one account, or null if that account isn't shared. */
export function review(key: string, { id, signers, thresholds }: AccountRecord): Holding | null {
  const mine = signers.find((s) => s.key === key);
  if (id === key || !mine || mine.weight === 0) return null;
  // Other kinds of signer (a hash, one transaction) aren't people.
  const others = signers.filter((s) => s.key !== key && s.weight > 0 && s.type === 'ed25519_public_key');
  const othersWeight = others.reduce((sum, s) => sum + s.weight, 0);
  // A threshold of 0 still takes one signature.
  const toPay = Math.max(1, thresholds.med_threshold);
  const toEdit = Math.max(1, thresholds.high_threshold);
  return {
    account: id,
    weight: mine.weight,
    toPay,
    paysAlone: mine.weight >= toPay,
    others: others.length,
    othersWeight,
    toEdit,
    stuck: othersWeight < toEdit,
  };
}

/** Every shared account that still accepts `key`. */
export async function checkKey(key: string): Promise<KeyReport> {
  // Even with a typo in it.
  if (/^S[A-Z2-7]{50,}$/.test(key))
    throw new Error('That looks like a secret key. Never paste it anywhere. This needs the public one.');
  if (!StrKey.isValidEd25519PublicKey(key)) throw new Error('Not a public key. It starts with G and has 56 characters.');
  const shared: Holding[] = [];
  let cursor = '';
  for (let page = 0; page < MAX_PAGES; page++) {
    const res = await fetch(`${HORIZON_URL}/accounts?signer=${key}&limit=${PAGE}&cursor=${cursor}`);
    if (!res.ok) throw new Error(`Stellar's public server answered ${res.status}. Try again in a minute.`);
    const records: AccountRecord[] = (await res.json())._embedded.records;
    for (const r of records) {
      const h = review(key, r);
      if (h) shared.push(h);
    }
    if (records.length < PAGE) return { key, shared, more: false };
    cursor = records[records.length - 1].paging_token;
  }
  return { key, shared, more: true };
}
