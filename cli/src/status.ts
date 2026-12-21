// npm run status [-- last]: reads a Lanyard org straight from Testnet.
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { type Deployment, readOrg } from 'lanyard-sdk';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const file = process.argv.includes('last') ? 'last-run.json' : 'testnet.json';
const short = (s: string) => `${s.slice(0, 4)}…${s.slice(-4)}`;
const xlm = (v: bigint) => (Number(v) / 1e7).toFixed(2);

async function main() {
  const dep: Deployment = JSON.parse(readFileSync(path.join(root, 'deployments', file), 'utf8'));
  const org = await readOrg(dep);
  const label = new Map(org.badges.map((b) => [b.id, b.label]));

  console.log(`Lanyard org from deployments/${file}, at ledger ${org.ledger}\n\nPeople`);
  for (const b of org.badges) {
    const status = !b.ownCode
      ? 'BORROWED CODE, do not trust'
      : b.revoked
        ? 'REVOKED'
        : b.pending
          ? `PAUSED, moves to ${short(b.pending.newKey)} at ${new Date(b.pending.readyAt * 1000).toISOString()}`
          : 'active';
    console.log(`  ${b.label.padEnd(18)} badge ${short(b.id)}  key ${short(b.key)} (v${b.keyVersion})  ${status}`);
  }

  console.log('\nTeam accounts');
  for (const a of org.accounts) {
    const of = `of ${a.members.length}`;
    const rule =
      a.dailyLimit === null
        ? `${a.largeThreshold} ${of} for everything`
        : `${a.threshold} ${of} up to ${xlm(a.dailyLimit)} XLM/day (${xlm(a.spentToday)} used today), ${a.largeThreshold} ${of} above`;
    console.log(`  ${a.name.padEnd(8)} ${short(a.id)}  ${xlm(a.balance)} XLM  ${rule}`);
    console.log(`           members: ${a.members.map((m) => label.get(m) ?? short(m)).join(', ')}`);
  }
}

main().catch((e) => {
  console.error(e instanceof Error ? e.message : e);
  process.exit(1);
});
