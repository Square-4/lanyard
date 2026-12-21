// Small pieces both views use.
export const short = (s: string, n = 4) => `${s.slice(0, n)}…${s.slice(-n)}`;
export const xlm = (v: bigint) => (Number(v) / 1e7).toLocaleString('en-US', { maximumFractionDigits: 2 });

const EXPERT = 'https://stellar.expert/explorer/testnet';
export const expert = {
  tx: (h: string) => `${EXPERT}/tx/${h}`,
  contract: (c: string) => `${EXPERT}/contract/${c}`,
  account: (g: string) => `${EXPERT}/account/${g}`,
};

export function Mono({ children, href }: { children: string; href: string }) {
  return (
    <a className="mono" href={href} target="_blank" rel="noreferrer" title={children}>
      {short(children, 5)}
    </a>
  );
}

/** What each refusal means, in words. */
const WHY: Record<string, string> = {
  NotAMember: 'one of these badges is not on this account',
  NotEnoughSigners: 'over the daily limit, so one badge is not enough',
  BadThresholds: 'the account could no longer reach its own quorum',
  AlreadyMember: 'already on this account',
  DuplicateKey: 'two badges with the same key count as one person',
  NotEnoughBalance: 'the account does not hold that much',
  Revoked: 'the org revoked this badge',
  WrongKey: "that phone is no longer this badge's key",
  RecoveryPending: 'the badge is paused while a recovery is under way',
  NoRecovery: 'there is no recovery to finish or refuse',
  TooEarly: 'the notice period is not over yet',
};

export function Refusal({ reason }: { reason: string }) {
  return (
    <span className="refused">
      refused: <span className="mono">{reason}</span>
      {WHY[reason] && ` (${WHY[reason]})`}
    </span>
  );
}
