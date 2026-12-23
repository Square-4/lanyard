// npm run check -- G…: which shared accounts on Stellar's main network still
// accept this key? Exits with 1 while there are any, so a script can wait for 0.
import { checkKey } from 'lanyard-sdk';

async function main() {
  const { shared, more } = await checkKey(process.argv[2] ?? '');
  if (shared.length === 0) return console.log('No shared account on mainnet accepts this key.');

  console.log(`${more ? 'More than ' : ''}${shared.length} shared account(s) on mainnet still accept this key:\n`);
  for (const h of shared) {
    const power = h.paysAlone ? 'can pay ALONE' : `weight ${h.weight} of the ${h.toPay} a payment needs`;
    const rest = h.stuck
      ? `the other ${h.others} can't remove it (${h.othersWeight} of ${h.toEdit})`
      : `the other ${h.others} can remove it`;
    console.log(`  ${h.account}  ${power}, ${rest}`);
  }
  console.log('\nEach one keeps its own list, so removing the key is one change per account.');
  process.exitCode = 1;
}

main().catch((e) => {
  console.error(e instanceof Error ? e.message : e);
  process.exit(2);
});
