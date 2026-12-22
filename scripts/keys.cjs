// Lists every ledger entry the reference deployment needs (contract
// instances, contract code, daily-spend records, token balances) and shows how long each one
// lives. Run: node scripts/keys.cjs [deployments/testnet.json]
const { createHash } = require('crypto');
const { readFileSync } = require('fs');
const path = require('path');
const sdk = require(path.join(__dirname, '../node_modules/@stellar/stellar-sdk'));
const { xdr, Address } = sdk;
const dep = require(path.resolve(process.argv[2] || path.join(__dirname, '../deployments/testnet.json')));
const P = xdr.ContractDataDurability.persistent;
const SECS_PER_LEDGER = 5;
const RPC_URL = 'https://soroban-testnet.stellar.org';

const data = (id, key) =>
  xdr.LedgerKey.contractData(new xdr.LedgerKeyContractData({ contract: new Address(id).toScAddress(), key, durability: P }));
const instance = (id) => data(id, xdr.ScVal.scvLedgerKeyContractInstance());

function allKeys() {
  const out = [];
  for (const b of dep.badges) out.push([`badge ${b.name}`, instance(b.id)]);
  for (const a of dep.accounts) {
    out.push([`account ${a.name}`, instance(a.id)]);
    out.push([
      `account ${a.name} spent(XLM)`,
      data(a.id, xdr.ScVal.scvVec([xdr.ScVal.scvSymbol('Spent'), new Address(dep.xlm).toScVal()])),
    ]);
    // The account's XLM balance lives in the native token contract's storage.
    out.push([
      `account ${a.name} XLM balance`,
      data(dep.xlm, xdr.ScVal.scvVec([xdr.ScVal.scvSymbol('Balance'), new Address(a.id).toScVal()])),
    ]);
  }
  for (const [n, h] of Object.entries(dep.wasmHashes))
    out.push([`code ${n}`, xdr.LedgerKey.contractCode(new xdr.LedgerKeyContractCode({ hash: Buffer.from(h, 'hex') }))]);
  // People whose key is a passkey, which is a contract too.
  for (const [n, keys] of Object.entries(dep.phones))
    for (const id of keys) if (id.startsWith('C')) out.push([`passkey ${n}`, instance(id)]);
  const passkeyWasm = readFileSync(path.join(__dirname, '../deployments/wasm/lanyard_passkey.wasm'));
  const hash = createHash('sha256').update(passkeyWasm).digest();
  out.push(['code passkey', xdr.LedgerKey.contractCode(new xdr.LedgerKeyContractCode({ hash }))]);
  return out;
}

async function liveKeys(server) {
  const latest = (await server.getLatestLedger()).sequence;
  const rows = [];
  for (const [name, key] of allKeys()) {
    const r = await server.getLedgerEntries(key);
    const e = r.entries[0];
    rows.push({ name, key, liveUntil: e ? e.liveUntilLedgerSeq : null, latest });
  }
  return rows;
}

module.exports = { liveKeys, sdk, RPC_URL };

if (require.main === module)
  (async () => {
    const server = new sdk.rpc.Server(RPC_URL);
    for (const r of await liveKeys(server)) {
      const days = r.liveUntil ? (((r.liveUntil - r.latest) * SECS_PER_LEDGER) / 86400).toFixed(1) : null;
      console.log(
        r.name.padEnd(30),
        r.liveUntil ? `live until ledger ${r.liveUntil} (~${days} days)` : 'not created (nothing to keep alive)',
      );
    }
  })().catch((e) => {
    console.error('ERR', e.message);
    process.exit(1);
  });
