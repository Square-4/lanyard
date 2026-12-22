// Put contract code on the network, and contracts made from it.
import { Address, type Keypair, Operation, xdr } from '@stellar/stellar-sdk';
import { fromHex, toHex } from './scval.ts';
import { must, predictContractId, server, submitOp } from './stellar.ts';

export const newSalt = () => crypto.getRandomValues(new Uint8Array(32));

export const sha256 = async (data: Uint8Array): Promise<Uint8Array> =>
  new Uint8Array(await crypto.subtle.digest('SHA-256', data as Uint8Array<ArrayBuffer>));

/** Upload contract code unless the network already has it. */
export async function uploadOnce(payer: Keypair, wasm: Uint8Array): Promise<{ hash: string; tx?: string }> {
  const hash = toHex(await sha256(wasm));
  const key = xdr.LedgerKey.contractCode(new xdr.LedgerKeyContractCode({ hash: fromHex(hash) }));
  const { entries, latestLedger } = await server.getLedgerEntries(key);
  if ((entries[0]?.liveUntilLedgerSeq ?? 0) > latestLedger) return { hash };
  return { hash, tx: must(await submitOp(payer, Operation.uploadContractWasm({ wasm })), 'uploading contract code') };
}

export async function deployContract(
  from: Keypair,
  wasmHash: string,
  constructorArgs: xdr.ScVal[],
  salt = newSalt(),
): Promise<{ id: string; tx: string }> {
  const address = new Address(from.publicKey());
  const op = Operation.createCustomContract({ address, wasmHash: fromHex(wasmHash), salt, constructorArgs });
  return { tx: must(await submitOp(from, op), 'deploying a contract'), id: predictContractId(from.publicKey(), salt) };
}
