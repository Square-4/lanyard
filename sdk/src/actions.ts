// What one person can do with their badge, given only addresses and their key.
// `Org` uses these, and so does the page on someone's own phone.
import type { Keypair } from '@stellar/stellar-sdk';
import { XLM } from './org.ts';
import { addr, i128, u64 } from './scval.ts';
import { type Key, type Refused, type Sent, type Signer, invoke } from './stellar.ts';

export const toStroops = (xlm: number) => BigInt(Math.round(xlm * 1e7));

/** Pay XLM from a team account. */
export function payFrom(payer: Keypair, account: string, to: string, xlm: number, badges: Signer[]): Promise<Sent | Refused> {
  const args = [addr(account), addr(to), i128(toStroops(xlm))];
  return invoke(payer, XLM, 'transfer', args, [{ kind: 'team', account, badges }]);
}

/** Move a badge to a new key. Both keys sign. */
export function rotateBadge(payer: Keypair, { badge, key }: Signer, next: Key): Promise<Sent | Refused> {
  const address = 'address' in next ? next.address : next.publicKey();
  return invoke(
    payer,
    badge,
    'rotate',
    [addr(address)],
    [
      { kind: 'badge', badge, key },
      { kind: 'key', key: next },
    ],
  );
}

/** Refuse the recovery that would finish at `readyAt`, and only that one. */
export function cancelRecovery(payer: Keypair, { badge, key }: Signer, readyAt: number): Promise<Sent | Refused> {
  return invoke(payer, badge, 'cancel_recovery', [u64(readyAt)], [{ kind: 'badge', badge, key }]);
}
