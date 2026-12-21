// npm run status [-- last]: reads a Lanyard org straight from Testnet.
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Address } from '@stellar/stellar-sdk';
import { read } from './stellar.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const file = process.argv.includes('last') ? 'last-run.json' : 'testnet.json';
const dep = JSON.parse(readFileSync(path.join(root, 'deployments', file), 'utf8'));
const a = (s: string) => new Address(s).toScVal();
const short = (s: string) => `${s.slice(0, 4)}…${s.slice(-4)}`;
const xlm = (v: bigint) => (Number(v) / 1e7).toFixed(2);

interface BadgeInfo {
  org: string;
  key: string;
  label: string;
  revoked: boolean;
  key_version: number;
}

async function main() {
  console.log(`Lanyard org from deployments/${file}\n`);
  const names = new Map<string, string>(dep.badges.map((b: { id: string; label: string }) => [b.id, b.label]));
  const keyNames = new Map<string, string>(Object.entries(dep.keys as Record<string, string>).map(([k, v]) => [v, k]));

  console.log('People (badges)');
  for (const b of dep.badges) {
    const i = await read<BadgeInfo>(b.id, 'info');
    const status = i.revoked ? 'REVOKED' : 'active';
    console.log(
      `  ${b.label.padEnd(20)} ${short(b.id)}  key ${keyNames.get(i.key) ?? short(i.key)} (v${i.key_version})  ${status}`,
    );
  }
  console.log('\nTeam accounts');
  for (const acc of dep.accounts) {
    const members = await read<string[]>(acc.id, 'members');
    const p = await read<{ threshold: number; large_threshold: number }>(acc.id, 'policy');
    const bal = await read<bigint>(dep.xlm, 'balance', [a(acc.id)]);
    const lim = await read<bigint | null>(acc.id, 'daily_limit', [a(dep.xlm)]);
    const spent = await read<bigint>(acc.id, 'spent_today', [a(dep.xlm)]);
    console.log(
      `  ${acc.name.padEnd(8)} ${short(acc.id)}  ${xlm(bal)} XLM  ` +
        (lim != null
          ? `${p.threshold} of ${members.length} up to ${xlm(lim)} XLM/day (spent today ${xlm(spent)}), ${p.large_threshold} of ${members.length} above`
          : `${p.large_threshold} of ${members.length} for everything`),
    );
    console.log(`           members: ${members.map((m) => names.get(m) ?? short(m)).join(', ')}`);
  }
}

main().catch((e) => {
  console.error(e instanceof Error ? e.message : e);
  process.exit(1);
});
