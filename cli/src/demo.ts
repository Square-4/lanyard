// npm run demo: deploys a fresh Lanyard org on Stellar Testnet and takes it
// through hiring-to-leaving, with real keys and real transactions.
//
//   npm run demo              -> your own run (deployments/last-run.json)
//   npm run demo -- --publish -> the reference run the README and live page use
//
// Nothing is mocked. Every "ok" is a Testnet transaction. Every "refused" is
// the network running the contracts' checks in simulation and saying no, and
// the demo stops if it says no for any reason other than the expected one.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  Org,
  RPC_URL,
  type Refused,
  type Sent,
  type Step,
  approveRequest,
  describe,
  explorerTx,
  requestPayment,
  softwarePasskey,
  submitRequest,
  toStep,
} from 'lanyard-sdk';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const publish = process.argv.includes('--publish');
/** Seconds of notice before a recovery takes effect. A real org would use a day or more. */
const RECOVERY_DELAY = 30;

const color = (c: number, s: string) => (process.stdout.isTTY ? `\x1b[${c}m${s}\x1b[0m` : s);
const steps: Step[] = [];

/** Run one step and stop the demo unless it ends exactly as `want` says:
 *  'ok', or the name of the contract error that must refuse it. */
async function step(title: string, who: string, want: string, run: () => Promise<Sent | Refused>) {
  const n = steps.length + 1;
  process.stdout.write(`${String(n).padStart(2)}. ${title} ... `);
  const r = await run();
  steps.push(toStep(n, title, who, r));
  const got = r.ok ? 'ok' : r.reason;
  console.log(r.ok ? color(32, 'ok') : color(33, `refused: ${got}`));
  if (r.ok) console.log(`      ${explorerTx(r.hash)}`);
  if (got !== want) throw new Error(`step ${n} should have been "${want}"${r.ok ? '' : `\n${r.detail}`}`);
}

async function main() {
  const started = Date.now();
  console.log(`Lanyard demo on Stellar Testnet (${RPC_URL})\n\nSetup`);
  const wasm = (name: string) => new Uint8Array(readFileSync(path.join(root, 'deployments', 'wasm', name)));
  const org = await Org.create({
    wasm: { badge: wasm('lanyard_badge.wasm'), teamAccount: wasm('lanyard_team_account.wasm') },
    recoveryDelay: RECOVERY_DELAY,
    onProgress: (line) => console.log(`  ${line}`),
    onKeys: (keys) => {
      // Throwaway Testnet keys. They stay on this machine: .secrets is gitignored.
      mkdirSync(path.join(root, '.secrets'), { recursive: true });
      const file = publish ? 'testnet-keys.local.json' : 'last-run-keys.local.json';
      writeFileSync(path.join(root, '.secrets', file), JSON.stringify(keys, null, 2));
    },
  });
  const now = (...names: Parameters<Org['signer']>[0][]) => names.map((n) => org.signer(n));

  console.log('\nEveryday spending');
  await step('Dave pays a 25 XLM bill from Ops on his own', 'Dave', 'ok', () => org.pay('ops', now('dave'), 25));
  await step('Dave tries to pay 150 XLM on his own, over the 100 XLM daily limit', 'Dave', 'NotEnoughSigners', () =>
    org.pay('ops', now('dave'), 150),
  );
  await step('Dave pays 20 XLM from Payroll with the same badge', 'Dave', 'ok', () => org.pay('payroll', now('dave'), 20));

  console.log('\nBob loses his phone');
  await step("Two admins start moving Bob's badge to a new phone", 'Alice + Carol', 'ok', () =>
    org.startRecovery('bob', ['alice', 'carol']),
  );
  await step("Whoever has Bob's lost phone tries to pay from Ops", "Bob's lost phone", 'RecoveryPending', () =>
    org.pay('ops', now('bob'), 10),
  );
  await step('Someone tries to finish the recovery before the notice is over', 'anyone', 'TooEarly', () =>
    org.finishRecovery('bob'),
  );
  await step('Meanwhile Alice gets a new phone and moves her own badge to it', 'Alice', 'ok', () => org.rotate('alice'));
  await step("The notice is over: Bob's badge moves to his new phone", 'anyone', 'ok', () =>
    org.finishRecovery('bob', { wait: true }),
  );
  await step("Bob's lost phone tries again", "Bob's lost phone", 'WrongKey', () => org.pay('ops', [org.oldPhone('bob')], 10));
  await step("Bob's new phone pays 10 XLM from Ops, which nobody edited", 'Bob', 'ok', () => org.pay('ops', now('bob'), 10));
  await step('Bob and Dave approve the 150 XLM payment together', 'Bob + Dave', 'ok', () =>
    org.pay('ops', now('bob', 'dave'), 150),
  );

  // On the live page this passkey is made by a phone and needs a fingerprint.
  // Here it is a key of the same kind held by this script.
  console.log('\nBob switches to a passkey, and approves from his own device');
  const passkey = await softwarePasskey(org.data.payer, wasm('lanyard_passkey.wasm'));
  await step('Bob moves his badge from a Stellar key to a passkey', 'Bob', 'ok', () => org.rotate('bob', passkey));
  const { payer, vendor, accounts } = org.data;
  const request = await requestPayment(accounts.ops, vendor.publicKey(), 120, now('dave'));
  await step('Dave asks for 120 XLM from Ops and tries to send it before Bob approves', 'Dave', 'NotEnoughSigners', () =>
    submitRequest(payer, request),
  );
  await step('Bob gets the request as a link, adds his approval and sends it', 'Dave + Bob', 'ok', async () =>
    submitRequest(payer, await approveRequest(request, org.signer('bob'))),
  );

  console.log('\nTwo admins try to take over a badge');
  await step("Alice and Bob start moving Carol's badge without asking her", 'Alice + Bob', 'ok', () =>
    org.startRecovery('carol', ['alice', 'bob']),
  );
  await step('Carol sees the notice and refuses, with the phone she still has', 'Carol', 'ok', () => org.cancelRecovery('carol'));

  console.log('\nDave leaves');
  await step("Two admins revoke Dave's badge, once", 'Alice + Carol', 'ok', () => org.revoke('dave', ['alice', 'carol']));
  await step('Dave tries to pay from Ops', 'Dave', 'Revoked', () => org.pay('ops', now('dave'), 5));
  await step('Dave tries to pay from Payroll', 'Dave', 'Revoked', () => org.pay('payroll', now('dave'), 5));
  await step('The admins put Carol on Payroll in his place', 'Alice + Bob', 'ok', () =>
    org.addMember('payroll', 'carol', ['alice', 'bob']),
  );
  await step('The admins take Dave off Payroll', 'Alice + Bob', 'ok', () =>
    org.removeMember('payroll', 'dave', ['alice', 'bob']),
  );
  await step('Alice and Carol pay a 150 XLM invoice from Payroll', 'Alice + Carol', 'ok', () =>
    org.pay('payroll', now('alice', 'carol'), 150),
  );

  const file = publish ? 'testnet.json' : 'last-run.json';
  const record = JSON.stringify(describe(org, steps), null, 2) + '\n';
  writeFileSync(path.join(root, 'deployments', file), record);
  writeFileSync(path.join(root, 'web', 'public', file), record);

  const ok = steps.filter((s) => s.ok).length;
  const secs = Math.round((Date.now() - started) / 1000);
  console.log(
    `\nAll ${steps.length} steps went as expected: ${ok} transactions, ${steps.length - ok} refusals, ${secs} seconds.`,
  );
  console.log(`Written to deployments/${file}`);
  if (!publish) console.log('See this org in the browser: npm run web, then open http://localhost:5173/?run=last');
}

main().catch((e) => {
  console.error(color(31, `\nDemo stopped: ${e instanceof Error ? e.message : e}`));
  process.exit(1);
});
