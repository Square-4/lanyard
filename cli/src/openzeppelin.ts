// npm run demo:openzeppelin: a Lanyard badge as the signer of somebody else's
// smart account. The account is OpenZeppelin's, compiled from their library as
// it is (examples/openzeppelin); it pays in Testnet USDC. The person gets a
// new key, then leaves, and the account is never edited.
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Address, Asset, BASE_FEE, Keypair, Operation, TransactionBuilder, nativeToScVal, xdr } from '@stellar/stellar-sdk';
import {
  PASSPHRASE,
  type Refused,
  type Sent,
  type Signer,
  buildAuthEntry,
  deployContract,
  explorerTx,
  friendbot,
  invoke,
  rotateBadge,
  send,
  server,
  signAs,
  signThroughBadge,
  submitSigned,
  uploadOnce,
  waitFor,
} from 'lanyard-sdk';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const wasm = (name: string) => new Uint8Array(readFileSync(path.join(root, 'deployments', 'wasm', name)));
/** Circle's USDC on Testnet. */
const USDC = new Asset('USDC', 'GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5');
const addr = (a: string) => new Address(a).toScVal();
const usd = (n: number) => nativeToScVal(BigInt(n * 1e7), { type: 'i128' });

async function classic(signers: Keypair[], ...operations: xdr.Operation[]) {
  const source = await server.getAccount(signers[0].publicKey());
  const b = new TransactionBuilder(source, { fee: String(Number(BASE_FEE) * 10), networkPassphrase: PASSPHRASE });
  operations.forEach((o) => b.addOperation(o));
  const tx = b.setTimeout(120).build();
  tx.sign(...signers);
  const { hash: id, status } = await send(tx);
  if (status !== 'PENDING') throw new Error(`the network rejected transaction ${id}: ${status}`);
  const done = await waitFor(id);
  if (done.status !== 'SUCCESS') throw new Error(`transaction ${id} ended as ${done.status}`);
}

async function show(title: string, want: string, run: () => Promise<Sent | Refused>) {
  process.stdout.write(`${title} ... `);
  const r = await run();
  const got = r.ok ? 'ok' : r.reason;
  console.log(r.ok ? `ok\n    ${explorerTx(r.hash)}` : `refused: ${got}`);
  if (got !== want) throw new Error(`this should have been "${want}"${r.ok ? '' : `\n${r.detail}`}`);
}

async function main() {
  console.log("A Lanyard badge on OpenZeppelin's smart account, paying in USDC on Testnet\n");
  const [payer, org, vendor, laptop, phone] = Array.from({ length: 5 }, () => Keypair.random());
  await friendbot(payer.publicKey());
  const badgeCode = await uploadOnce(payer, wasm('lanyard_badge.wasm'));
  const accountCode = await uploadOnce(payer, wasm('openzeppelin_account.wasm'));
  const create = [org, vendor, laptop, phone].map((k) =>
    Operation.createAccount({ destination: k.publicKey(), startingBalance: '10' }),
  );
  await classic(
    [payer, vendor],
    ...create,
    Operation.changeTrust({ asset: USDC }),
    Operation.changeTrust({ asset: USDC, source: vendor.publicKey() }),
    // Bought on Testnet's own exchange, so there is no faucet to visit.
    Operation.pathPaymentStrictReceive({
      sendAsset: Asset.native(),
      sendMax: '2000',
      destination: payer.publicKey(),
      destAsset: USDC,
      destAmount: '20',
    }),
  );

  // For brevity the badge's org is one key here. In Lanyard it is the admins' account.
  const { id: badge } = await deployContract(payer, badgeCode.hash, [
    addr(org.publicKey()),
    addr(laptop.publicKey()),
    nativeToScVal('Erin (contractor)', { type: 'string' }),
    nativeToScVal(0, { type: 'u64' }),
  ]);
  const { id: account } = await deployContract(payer, accountCode.hash, [xdr.ScVal.scvVec([addr(badge)])]);
  const usdc = USDC.contractId(PASSPHRASE);
  const funded = await invoke(payer, usdc, 'transfer', [addr(payer.publicKey()), addr(account), usd(20)]);
  if (!funded.ok) throw new Error(`could not fund the account: ${funded.detail}`);
  console.log(`OpenZeppelin account ${account}\nits only signer, a badge ${badge}\n`);

  const pay = (signer: Signer) => payFromOpenZeppelin(payer, account, usdc, vendor.publicKey(), signer);
  await show('Erin pays 5 USDC, approving with her badge', 'ok', () => pay({ badge, key: laptop }));
  await show('She moves her badge to a new phone', 'ok', () => rotateBadge(payer, { badge, key: laptop }, phone));
  await show('Her old laptop tries to pay', 'WrongKey', () => pay({ badge, key: laptop }));
  await show('Her new phone pays 5 USDC', 'ok', () => pay({ badge, key: phone }));
  await show('She leaves, and the org revokes her badge', 'ok', () =>
    invoke(payer, badge, 'revoke', [], [{ kind: 'key', key: org }]),
  );
  await show('She tries to pay', 'Revoked', () => pay({ badge, key: phone }));
  console.log('\nThe OpenZeppelin account was deployed once and never changed.');
}

/** OpenZeppelin's accounts ask a contract signer for an authorization of its
 *  own: "I approve what this account is being asked to approve". */
async function payFromOpenZeppelin(payer: Keypair, account: string, token: string, to: string, signer: Signer) {
  const call = new xdr.InvokeContractArgs({
    contractAddress: new Address(token).toScAddress(),
    functionName: 'transfer',
    args: [addr(account), addr(to), usd(5)],
  });
  const validUntil = (await server.getLatestLedger()).sequence + 120;
  const rules = nativeToScVal([0], { type: 'u32' });
  const delegated = xdr.ScVal.scvVec([xdr.ScVal.scvSymbol('Delegated'), addr(signer.badge)]);
  const struct = (fields: Record<string, xdr.ScVal>) =>
    xdr.ScVal.scvMap(Object.entries(fields).map(([k, val]) => new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol(k), val })));

  let payload = new Uint8Array();
  const accountEntry = await signAs(
    buildAuthEntry(account, call),
    {
      address: account,
      sign: async (p) => {
        payload = p as Uint8Array<ArrayBuffer>;
        return struct({
          context_rule_ids: rules,
          signers: xdr.ScVal.scvMap([new xdr.ScMapEntry({ key: delegated, val: xdr.ScVal.scvBytes(new Uint8Array()) })]),
        });
      },
    },
    validUntil,
  );
  const approval = new xdr.InvokeContractArgs({
    contractAddress: new Address(account).toScAddress(),
    functionName: '__check_auth',
    args: [struct({ account: addr(account), context_rule_ids: rules, signature_payload: xdr.ScVal.scvBytes(payload) })],
  });
  const badgeEntry = await signThroughBadge(buildAuthEntry(signer.badge, approval), signer, validUntil);
  return submitSigned(payer, xdr.HostFunction.hostFunctionTypeInvokeContract(call), [accountEntry, badgeEntry]);
}

main().catch((e) => {
  console.error(`\nDemo stopped: ${e instanceof Error ? e.message : e}`);
  process.exit(1);
});
