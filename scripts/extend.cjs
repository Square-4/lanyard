// Extends every entry from keys.cjs so the reference deployment survives
// judging (default TTLs run out in days). Pays the fee from the deployment's
// fee payer, whose secret stays in .secrets/ (gitignored).
// Run: node scripts/extend.cjs [ledgers]   default 1,036,800 = ~60 days
const path = require('path');
const { liveKeys, sdk, RPC_URL } = require('./keys.cjs');
const { rpc, TransactionBuilder, Operation, Keypair, SorobanDataBuilder, Networks, BASE_FEE } = sdk;
const secrets = require(path.join(__dirname, '../.secrets/testnet-keys.local.json'));
const EXTEND_TO = Number(process.argv[2] || 1_036_800);

(async () => {
  const server = new rpc.Server(RPC_URL);
  const kp = Keypair.fromSecret(secrets.payer);
  const keys = (await liveKeys(server)).filter((r) => r.liveUntil).map((r) => r.key);
  let tx = new TransactionBuilder(await server.getAccount(kp.publicKey()), { fee: BASE_FEE, networkPassphrase: Networks.TESTNET })
    .addOperation(Operation.extendFootprintTtl({ extendTo: EXTEND_TO }))
    .setSorobanData(new SorobanDataBuilder().setReadOnly(keys).build())
    .setTimeout(120)
    .build();
  tx = await server.prepareTransaction(tx);
  tx.sign(kp);
  const sent = await server.sendTransaction(tx);
  console.log('extending', keys.length, 'entries to', EXTEND_TO, 'ledgers:', sent.status, sent.hash);
  if (sent.status === 'ERROR') process.exit(1);
  for (let i = 0; i < 40; i++) {
    await new Promise((r) => setTimeout(r, 1500));
    const g = await server.getTransaction(sent.hash);
    if (g.status !== 'NOT_FOUND') {
      console.log('result', g.status, 'ledger', g.ledger);
      if (g.status !== 'SUCCESS') process.exit(1);
      break;
    }
  }
})().catch((e) => {
  console.error('ERR', e.message || e);
  process.exit(1);
});
