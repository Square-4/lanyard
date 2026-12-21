// npm run demo: deploys a fresh Lanyard org on Stellar Testnet and runs the
// whole people-lifecycle against it, with real keys and real transactions.
//
//   npm run demo              -> your own run (deployments/last-run.json)
//   npm run demo -- --publish -> the reference run the README and live page use
//
// Nothing is mocked: every "ok" step is a Testnet transaction, and every
// "refused" step is the network's own simulation refusing to authorize it,
// with the contract error code that caused it.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createHash, randomBytes } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Address, Asset, Keypair, Operation, TransactionBuilder, BASE_FEE, nativeToScVal, xdr } from '@stellar/stellar-sdk';
import {
  PASSPHRASE,
  RPC_URL,
  type Approval,
  type Refused,
  type Sent,
  explorerTx,
  friendbot,
  invoke,
  predictContractId,
  read,
  server,
  submitOp,
} from './stellar.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const publish = process.argv.includes('--publish');
const XLM = Asset.native().contractId(PASSPHRASE);
const STROOPS = 10_000_000n;
const xlm = (n: number) => BigInt(n) * STROOPS;

const addr = (a: string) => new Address(a).toScVal();
const u32 = (n: number) => nativeToScVal(n, { type: 'u32' });
const i128 = (n: bigint) => nativeToScVal(n, { type: 'i128' });
const str = (s: string) => nativeToScVal(s, { type: 'string' });
const vec = (v: xdr.ScVal[]) => xdr.ScVal.scvVec(v);

type Step = {
  n: number;
  title: string;
  who: string;
  expect: 'ok' | 'refused';
  /** For a refusal: the contract error that must be the cause. */
  expectReason?: string;
  ok: boolean;
  hash?: string;
  ledger?: number;
  reason?: string;
  at: string;
};

const color = (c: number, s: string) => (process.stdout.isTTY ? `\x1b[${c}m${s}\x1b[0m` : s);
const steps: Step[] = [];

async function step(
  title: string,
  who: string,
  want: 'ok' | { refused: string },
  run: () => Promise<Sent | Refused>,
): Promise<Sent | Refused> {
  const n = steps.length + 1;
  const expect = want === 'ok' ? 'ok' : 'refused';
  const expectReason = want === 'ok' ? undefined : want.refused;
  process.stdout.write(`${String(n).padStart(2)}. ${title} ... `);
  const r = await run();
  const s: Step = { n, title, who, expect, expectReason, ok: r.ok, at: new Date().toISOString() };
  if (r.ok) {
    s.hash = r.hash;
    s.ledger = r.ledger;
  } else {
    s.reason = r.reason;
  }
  steps.push(s);
  const asExpected = r.ok ? expect === 'ok' : r.reason === expectReason;
  const label = r.ok ? color(32, 'ok') : color(33, `refused: ${r.reason}`);
  console.log(`${label}${asExpected ? '' : color(31, '  <-- NOT AS EXPECTED')}`);
  if (r.ok) console.log(`      ${explorerTx(r.hash)}`);
  if (!asExpected) {
    if (!r.ok) console.log(r.detail);
    throw new Error(`step ${n} did not go as expected`);
  }
  return r;
}

function must(r: Sent | Refused, what: string): Sent {
  if (!r.ok) throw new Error(`${what} failed: ${r.reason}\n${r.detail}`);
  return r;
}

async function deployContract(payer: Keypair, wasmHash: Buffer, args: xdr.ScVal[], salt = randomBytes(32)) {
  const id = predictContractId(payer.publicKey(), salt);
  const op = Operation.createCustomContract({ address: new Address(payer.publicKey()), wasmHash, salt, constructorArgs: args });
  const r = must(await submitOp(payer, op), `deploy ${id}`);
  return { id, hash: r.hash };
}

async function uploadWasm(payer: Keypair, file: string) {
  const wasm = readFileSync(file);
  const wasmHash = createHash('sha256').update(wasm).digest();
  const r = must(await submitOp(payer, Operation.uploadContractWasm({ wasm })), `upload ${file}`);
  return { wasmHash, hash: r.hash };
}

async function main() {
  console.log(`Lanyard demo on Stellar Testnet (${RPC_URL})\n`);
  const payer = Keypair.random();
  const people = {
    alice: Keypair.random(),
    bob: Keypair.random(),
    carol: Keypair.random(),
    dave: Keypair.random(),
    bobNewPhone: Keypair.random(),
    aliceNewPhone: Keypair.random(),
  };
  const vendor = Keypair.random();
  const setupTx: Record<string, string> = {};

  console.log('Setup');
  console.log('  funding a fee payer with friendbot');
  await friendbot(payer.publicKey());

  console.log("  creating the people's G accounts and a vendor account");
  {
    const src = await server.getAccount(payer.publicKey());
    const b = new TransactionBuilder(src, { fee: String(Number(BASE_FEE) * 10), networkPassphrase: PASSPHRASE });
    for (const kp of [...Object.values(people), vendor])
      b.addOperation(Operation.createAccount({ destination: kp.publicKey(), startingBalance: '5' }));
    const tx = b.setTimeout(120).build();
    tx.sign(payer);
    const sent = await server.sendTransaction(tx);
    if (sent.status === 'ERROR') throw new Error('createAccount batch failed');
    for (let i = 0; i < 40; i++) {
      const g = await server.getTransaction(sent.hash);
      if (g.status === 'SUCCESS') break;
      if (g.status === 'FAILED') throw new Error('createAccount batch failed');
      await new Promise((r) => setTimeout(r, 1500));
    }
    setupTx.createAccounts = sent.hash;
  }

  const wasmDir = path.join(root, 'deployments', 'wasm');
  console.log('  uploading contract code');
  const badgeWasm = await uploadWasm(payer, path.join(wasmDir, 'lanyard_badge.wasm'));
  const teamWasm = await uploadWasm(payer, path.join(wasmDir, 'lanyard_team_account.wasm'));
  setupTx.uploadBadge = badgeWasm.hash;
  setupTx.uploadTeamAccount = teamWasm.hash;

  // The admin account is the org of every badge and every account, itself
  // included. Its address is fixed by (deployer, salt), so badges can name it
  // before it exists.
  const adminSalt = randomBytes(32);
  const admin = predictContractId(payer.publicKey(), adminSalt);

  console.log('  deploying one badge per person');
  const badge: Record<'alice' | 'bob' | 'carol' | 'dave', string> = { alice: '', bob: '', carol: '', dave: '' };
  const labels = { alice: 'Alice (finance)', bob: 'Bob (engineering)', carol: 'Carol (CEO)', dave: 'Dave (ops)' };
  for (const name of ['alice', 'bob', 'carol', 'dave'] as const) {
    const d = await deployContract(payer, badgeWasm.wasmHash, [addr(admin), addr(people[name].publicKey()), str(labels[name])]);
    badge[name] = d.id;
    setupTx[`badge_${name}`] = d.hash;
  }

  console.log('  deploying the admin, ops and payroll team accounts');
  const noLimits = vec([]);
  const xlmLimit = (n: number) => vec([vec([addr(XLM), i128(xlm(n))])]);
  const adminAcct = await deployContract(
    payer,
    teamWasm.wasmHash,
    [addr(admin), vec([addr(badge.alice), addr(badge.bob), addr(badge.carol)]), u32(2), u32(2), noLimits],
    adminSalt,
  );
  if (adminAcct.id !== admin) throw new Error('admin address prediction mismatch');
  setupTx.account_admin = adminAcct.hash;
  const ops = await deployContract(payer, teamWasm.wasmHash, [
    addr(admin),
    vec([addr(badge.bob), addr(badge.dave)]),
    u32(1),
    u32(2),
    xlmLimit(100),
  ]);
  setupTx.account_ops = ops.hash;
  const payroll = await deployContract(payer, teamWasm.wasmHash, [
    addr(admin),
    vec([addr(badge.alice), addr(badge.dave)]),
    u32(1),
    u32(2),
    xlmLimit(100),
  ]);
  setupTx.account_payroll = payroll.hash;

  console.log('  funding ops (600 XLM) and payroll (400 XLM)');
  setupTx.fund_ops = must(
    await invoke(payer, XLM, 'transfer', [addr(payer.publicKey()), addr(ops.id), i128(xlm(600))]),
    'fund ops',
  ).hash;
  setupTx.fund_payroll = must(
    await invoke(payer, XLM, 'transfer', [addr(payer.publicKey()), addr(payroll.id), i128(xlm(400))]),
    'fund payroll',
  ).hash;

  const pay = (account: string, signers: { badge: string; key: Keypair }[], amount: number) =>
    invoke(
      payer,
      XLM,
      'transfer',
      [addr(account), addr(vendor.publicKey()), i128(xlm(amount))],
      [{ kind: 'team', account, badges: signers }],
    );
  const as = (name: keyof typeof badge, key: Keypair) => ({ badge: badge[name], key });
  const byAdmins = (...signers: { badge: string; key: Keypair }[]): Approval => ({
    kind: 'team',
    account: admin,
    badges: signers,
  });

  console.log('\nLifecycle');
  await step('Dave pays a 25 XLM bill from Ops on his own', 'Dave', 'ok', () => pay(ops.id, [as('dave', people.dave)], 25));
  await step(
    'Dave tries 150 XLM from Ops on his own (over the 100 XLM daily limit)',
    'Dave',
    { refused: 'NotEnoughSigners' },
    () => pay(ops.id, [as('dave', people.dave)], 150),
  );
  await step('Dave pays 20 XLM from Payroll with the same badge', 'Dave', 'ok', () =>
    pay(payroll.id, [as('dave', people.dave)], 20),
  );
  await step("Bob loses his phone: Alice and Carol move Bob's badge to his new key", 'Alice + Carol', 'ok', () =>
    invoke(
      payer,
      badge.bob,
      'recover',
      [addr(people.bobNewPhone.publicKey())],
      [byAdmins(as('alice', people.alice), as('carol', people.carol)), { kind: 'key', key: people.bobNewPhone }],
    ),
  );
  await step("Bob's old key tries to pay from Ops", 'Bob (old key)', { refused: 'WrongKey' }, () =>
    pay(ops.id, [as('bob', people.bob)], 10),
  );
  await step("Bob's new key pays 10 XLM from Ops, no change to Ops needed", 'Bob (new key)', 'ok', () =>
    pay(ops.id, [as('bob', people.bobNewPhone)], 10),
  );
  await step('Bob (new key) and Dave approve the 150 XLM payment from Ops together', 'Bob + Dave', 'ok', () =>
    pay(ops.id, [as('bob', people.bobNewPhone), as('dave', people.dave)], 150),
  );
  await step('Alice gets a new phone and rotates her own key', 'Alice', 'ok', () =>
    invoke(
      payer,
      badge.alice,
      'rotate',
      [addr(people.aliceNewPhone.publicKey())],
      [
        { kind: 'badge', badge: badge.alice, key: people.alice },
        { kind: 'key', key: people.aliceNewPhone },
      ],
    ),
  );
  await step("Dave leaves: Alice and Carol revoke Dave's badge in one transaction", 'Alice + Carol', 'ok', () =>
    invoke(payer, badge.dave, 'revoke', [], [byAdmins(as('alice', people.aliceNewPhone), as('carol', people.carol))]),
  );
  await step("Dave's key tries to pay from Ops", 'Dave', { refused: 'Revoked' }, () => pay(ops.id, [as('dave', people.dave)], 5));
  await step("Dave's key tries to pay from Payroll", 'Dave', { refused: 'Revoked' }, () =>
    pay(payroll.id, [as('dave', people.dave)], 5),
  );
  await step('Admins put Carol on Payroll in place of Dave', 'Alice + Bob', 'ok', () =>
    invoke(
      payer,
      payroll.id,
      'add_member',
      [addr(badge.carol)],
      [byAdmins(as('alice', people.aliceNewPhone), as('bob', people.bobNewPhone))],
    ),
  );
  await step('Admins take Dave off Payroll', 'Alice + Bob', 'ok', () =>
    invoke(
      payer,
      payroll.id,
      'remove_member',
      [addr(badge.dave)],
      [byAdmins(as('alice', people.aliceNewPhone), as('bob', people.bobNewPhone))],
    ),
  );
  await step('Alice and Carol pay a 150 XLM invoice from Payroll', 'Alice + Carol', 'ok', () =>
    pay(payroll.id, [as('alice', people.aliceNewPhone), as('carol', people.carol)], 150),
  );

  const vendorPaid = await read<bigint>(XLM, 'balance', [addr(vendor.publicKey())]);
  console.log(`\nVendor received ${Number(vendorPaid) / 1e7} XLM in total.`);

  const deployment = {
    network: 'testnet',
    rpcUrl: RPC_URL,
    createdAt: new Date().toISOString(),
    xlm: XLM,
    wasmHashes: { badge: badgeWasm.wasmHash.toString('hex'), teamAccount: teamWasm.wasmHash.toString('hex') },
    payer: payer.publicKey(),
    vendor: vendor.publicKey(),
    badges: (['alice', 'bob', 'carol', 'dave'] as const).map((n) => ({ name: n, label: labels[n], id: badge[n] })),
    accounts: [
      { name: 'admin', id: admin, note: 'Org root: recovers/revokes badges, manages members. 2 of 3.' },
      { name: 'ops', id: ops.id, note: '1 badge up to 100 XLM/day, else 2.' },
      { name: 'payroll', id: payroll.id, note: '1 badge up to 100 XLM/day, else 2.' },
    ],
    keys: Object.fromEntries(Object.entries(people).map(([k, v]) => [k, v.publicKey()])),
    setupTx,
    lifecycle: steps,
  };

  const outName = publish ? 'testnet.json' : 'last-run.json';
  mkdirSync(path.join(root, 'deployments'), { recursive: true });
  writeFileSync(path.join(root, 'deployments', outName), JSON.stringify(deployment, null, 2));
  writeFileSync(path.join(root, 'web', 'public', outName), JSON.stringify(deployment, null, 2));
  // Secrets of this throwaway run stay on this machine (gitignored).
  mkdirSync(path.join(root, '.secrets'), { recursive: true });
  const secrets = {
    payer: payer.secret(),
    vendor: vendor.secret(),
    ...Object.fromEntries(Object.entries(people).map(([k, v]) => [k, v.secret()])),
  };
  writeFileSync(
    path.join(root, '.secrets', publish ? 'testnet-keys.local.json' : 'last-run-keys.local.json'),
    JSON.stringify(secrets, null, 2),
  );

  const ok = steps.filter((s) => s.ok).length;
  console.log(`\n${steps.length} steps as expected (${ok} transactions, ${steps.length - ok} refusals).`);
  console.log(`Written: deployments/${outName}`);
  console.log(
    publish
      ? 'Live page: https://square-4.github.io/lanyard/'
      : 'See it in the browser: npm run web, then open http://127.0.0.1:5173/?run=last',
  );
}

main().catch((e) => {
  console.error(color(31, `\nDemo stopped: ${e instanceof Error ? e.message : e}`));
  process.exit(1);
});
