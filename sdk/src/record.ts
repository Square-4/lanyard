// The public record of an org and what was done with it: what the demo writes
// to deployments/*.json and the page shows. Addresses and hashes only.
import { NAMES, LABELS, type Name, type Org, XLM } from './org.ts';
import type { OrgIds } from './state.ts';
import type { Refused, Sent } from './stellar.ts';

export interface Step {
  n: number;
  title: string;
  who: string;
  ok: boolean;
  /** The transaction, if it was approved. */
  hash?: string;
  ledger?: number;
  /** The contract error, if it was refused. */
  reason?: string;
  at: string;
}

export interface Deployment extends OrgIds {
  createdAt: string;
  wasmHashes: { badge: string; teamAccount: string };
  payer: string;
  vendor: string;
  /** Each person's keys, oldest first. */
  phones: Record<string, string[]>;
  setupTx: Record<string, string>;
  lifecycle: Step[];
}

export function toStep(n: number, title: string, who: string, r: Sent | Refused): Step {
  const at = new Date().toISOString();
  return r.ok
    ? { n, title, who, ok: true, hash: r.hash, ledger: r.ledger, at }
    : { n, title, who, ok: false, reason: r.reason, at };
}

export function describe(org: Org, lifecycle: Step[]): Deployment {
  const d = org.data;
  return {
    createdAt: d.createdAt,
    xlm: XLM,
    wasmHashes: d.wasmHashes,
    payer: d.payer.publicKey(),
    vendor: d.vendor.publicKey(),
    badges: NAMES.map((n) => ({ name: n, label: LABELS[n], id: d.people[n].badge })),
    accounts: Object.entries(d.accounts).map(([name, id]) => ({ name, id })),
    phones: Object.fromEntries(
      NAMES.map((n: Name) => [
        n,
        [...d.people[n].oldKeys]
          .reverse()
          .concat(d.people[n].key)
          .map((k) => k.publicKey()),
      ]),
    ),
    setupTx: d.setupTx,
    lifecycle,
  };
}
