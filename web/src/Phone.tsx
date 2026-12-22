// The pages someone sees on their own phone: take a badge, approve a payment,
// and look after the badge. The key is a passkey, so approving is a
// fingerprint. Nothing here talks to a server of ours: there is none.
import { type ReactNode, useCallback, useEffect, useState } from 'react';
import { Keypair } from '@stellar/stellar-sdk';
import {
  type BadgeState,
  LABELS,
  type OrgState,
  type Refused,
  type Sent,
  XLM,
  approveRequest,
  cancelRecovery,
  deployPasskey,
  friendbot,
  readOrg,
  paidIn,
  readRequest,
  requestPayment,
  rotateBadge,
  submitRequest,
} from 'lanyard-sdk';
import passkeyWasm from '../../deployments/wasm/lanyard_passkey.wasm?url';
import { Share } from './Share';
import {
  type Invite,
  type MyBadge,
  approveLink,
  forgetBadge,
  loadBadge,
  loadJoining,
  payerOf,
  readInvite,
  saveBadge,
  saveJoining,
  signerOf,
} from './device';
import { Mono, Refusal, bytes, cap, exact, expert, message, xlm } from './ui';
import { canUsePasskeys, createPasskey } from './webauthn';

export type PhoneRoute = { page: 'join' | 'approve'; data: string } | { page: 'badge' };

export function phoneRoute(hash: string): PhoneRoute | null {
  if (hash === '#badge') return { page: 'badge' };
  const [, page, data] = /^#(join|approve)=(.+)$/.exec(hash) ?? [];
  return page ? { page: page as 'join' | 'approve', data } : null;
}

export function Phone({ route }: { route: PhoneRoute }) {
  if (!canUsePasskeys()) {
    return (
      <Card title="This browser can't use passkeys">
        <p>If you opened the link inside another app, open it in Chrome, Safari or Edge instead.</p>
      </Card>
    );
  }
  if (route.page === 'join') return <Join key={route.data} invite={route.data} />;
  const mine = loadBadge();
  if (!mine) {
    return (
      <Card title="No badge here">
        <p>This browser has no badge yet. Open the link in the browser you used to take your badge.</p>
        <a href="#try">Open an org of your own</a>
      </Card>
    );
  }
  return route.page === 'approve' ? <Approve key={route.data} mine={mine} request={route.data} /> : <Badge mine={mine} />;
}

function Card({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="phone">
      <h1>{title}</h1>
      {children}
    </section>
  );
}

/** Runs one thing at a time, and keeps what it is doing or why it failed. */
function useTask() {
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const run = async (what: string, task: (say: (line: string) => void) => Promise<void>) => {
    setBusy(what);
    setError(null);
    try {
      await task(setBusy);
    } catch (e) {
      const cancelled = e instanceof DOMException && e.name === 'NotAllowedError';
      setError(cancelled ? 'Nothing was signed: the passkey request was closed or timed out. Try again.' : message(e));
    } finally {
      setBusy(null);
    }
  };
  const status = (
    <div role="status">
      {busy && (
        <p>
          <span className="spin" /> {busy}…
        </p>
      )}
      {error && <div className="error">{error}</div>}
    </div>
  );
  return { busy: busy !== null, run, status };
}

function Join({ invite: text }: { invite: string }) {
  try {
    const invite = readInvite(text);
    const mine = loadBadge();
    if (mine && mine.badge !== invite.badge) return <HasBadge mine={mine} />;
    return <TakeBadge invite={invite} />;
  } catch (e) {
    return <Card title="Something is missing">{message(e)}</Card>;
  }
}

function HasBadge({ mine }: { mine: MyBadge }) {
  const forget = () => {
    forgetBadge();
    location.reload();
  };
  return (
    <Card title="This browser already has a badge">
      <p>
        It holds {LABELS[mine.name]} from another org. Taking this one replaces it, and this browser could not approve as that
        person any more.
      </p>
      <button className="primary big" onClick={forget}>
        Forget the old badge
      </button>
      <p>
        <a href="#badge">Keep it</a>
      </p>
    </Card>
  );
}

function TakeBadge({ invite: { secret, ...badge } }: { invite: Invite }) {
  const { busy, run, status } = useTask();
  const [ready, setReady] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const [made, setMade] = useState<MyBadge | null>(null);
  const label = LABELS[badge.name];
  const oldKey = Keypair.fromSecret(secret);

  const finish = (mine: MyBadge) => {
    saveBadge(mine);
    // Replaces the used invitation, so the back button doesn't return to it.
    location.replace('#badge');
  };

  /** Done, if the badge is on a passkey this browser made. */
  const check = async (): Promise<boolean> => {
    const { badges } = await readOrg({ xlm: XLM, badges: [{ name: badge.name, label, id: badge.badge }], accounts: [] });
    const { key } = badges[0];
    const mine = [loadBadge(), loadJoining()].find((b) => b?.badge === badge.badge) ?? null;
    if (mine && key === mine.passkey.address) {
      finish(mine);
      return true;
    }
    if (key !== oldKey.publicKey()) throw new Error('This invitation has been used, or the badge has moved on since.');
    setMade(mine);
    return false;
  };
  useEffect(() => {
    check().then(
      () => setReady(true),
      (e) => setProblem(message(e)),
    );
    // Once per invitation: the parent remounts this for a new one.
  }, []);

  const make = () =>
    run('Waiting for you', async (say) => {
      const { id, publicKey } = await createPasskey(label);
      say('Getting test money for the network fees');
      const payer = Keypair.random();
      await friendbot(payer.publicKey());
      say('Putting your passkey on Stellar');
      const { id: address } = await deployPasskey(payer, await bytes(passkeyWasm), publicKey);
      setMade({ ...badge, passkey: { address, id }, payer: payer.secret() });
    });

  const take = (mine: MyBadge) =>
    run('Moving the badge to this phone', async () => {
      saveJoining(mine);
      try {
        const r = await rotateBadge(payerOf(mine), { badge: mine.badge, key: oldKey }, signerOf(mine).key);
        if (!r.ok) throw new Error(`Testnet refused: ${r.reason}`);
        finish(mine);
      } catch (e) {
        // The answer may be lost when the move itself is not.
        if (!(await check())) throw e;
      }
    });

  if (problem) return <Card title="Can't take this badge">{problem}</Card>;
  return (
    <Card title={`You are ${label}`}>
      <p>
        Take {cap(badge.name)}'s badge onto this device. After that, only your fingerprint, face or PIN approves as{' '}
        {cap(badge.name)}, on every account the badge is on.
      </p>
      {made ? (
        <button className="primary big" disabled={busy} onClick={() => take(made)}>
          2. Sign, and take the badge
        </button>
      ) : (
        <button className="primary big" disabled={busy || !ready} onClick={make}>
          1. Make a passkey
        </button>
      )}
      {status}
      <p className="small">Test network, test money. No app, wallet or sign-up, and your fingerprint never leaves the device.</p>
    </Card>
  );
}

/** Sends an approved request, or passes it on if it needs more people. */
function Outcome({ result, request }: { result: Sent | Refused; request: string }) {
  if (result.ok) {
    return (
      <p className="done">
        Paid. <Mono href={expert.tx(result.hash)}>{result.hash}</Mono>
      </p>
    );
  }
  if (result.reason !== 'NotEnoughSigners') return <Refusal reason={result.reason} />;
  return (
    <>
      <p>You have approved it, but this account needs one more person. Send it on:</p>
      <Share link={approveLink(request)} what="A payment to approve" />
    </>
  );
}

function Approve({ mine, request }: { mine: MyBadge; request: string }) {
  const { busy, run, status } = useTask();
  const [state, setState] = useState<OrgState | null>(null);
  const [paid, setPaid] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const [outcome, setOutcome] = useState<{ result: Sent | Refused; request: string } | null>(null);

  useEffect(() => {
    void (async () => {
      const asked = readRequest(request);
      const account = Object.entries(mine.accounts).find(([, id]) => id === asked.account);
      if (!account || asked.token !== XLM) throw new Error('This is not a payment from an account your badge knows.');
      const ids = [...new Set([mine.badge, ...asked.badges])];
      setPaid((await paidIn(request)) !== null);
      setState(
        await readOrg({
          xlm: XLM,
          badges: ids.map((id) => ({ id, name: id, label: '' })),
          accounts: [{ name: account[0], id: account[1] }],
        }),
      );
    })().catch((e) => setProblem(message(e)));
  }, [mine, request]);

  if (problem) return <Card title="Can't show this request">{problem}</Card>;
  if (!state) return <Card title="Reading the request…"> </Card>;

  const asked = readRequest(request);
  const [account] = state.accounts;
  const minutes = Math.floor(((asked.validUntil - state.ledger) * 5) / 60);
  // Anyone can attach anything to a link, so name only badges on the account.
  const signed = state.badges.filter((b) => asked.badges.includes(b.id) && account.members.includes(b.id));
  const names = signed.map((b) => b.label);
  const approve = () =>
    run('Waiting for you', async (say) => {
      const approved = await approveRequest(request, signerOf(mine));
      say('Sending it to Testnet');
      setOutcome({ request: approved, result: await submitRequest(payerOf(mine), approved) });
    });

  return (
    <Card title={`Pay ${exact(asked.amount)} XLM from ${cap(account.name)}?`}>
      <dl>
        <dt>To</dt>
        <dd>
          {asked.to === mine.vendor ? 'the vendor' : <span className="refused">Not your org's vendor. Check this address:</span>}
          <div className="address">{asked.to}</div>
        </dd>
        <dt>Approvals attached</dt>
        <dd>{names.length > 0 ? `${names.join(', ')} (checked when it is sent)` : 'none yet'}</dd>
        <dt>{cap(account.name)} holds</dt>
        <dd>{xlm(account.balance)} XLM</dd>
      </dl>
      {outcome ? (
        <Outcome {...outcome} />
      ) : paid ? (
        <p className="done">This has been paid already.</p>
      ) : minutes < 1 ? (
        <p className="refused">This request has expired. Ask for a new one.</p>
      ) : (
        <>
          <button className="primary big" disabled={busy} onClick={approve}>
            Approve as {cap(mine.name)}
          </button>
          <p className="small">Can be approved for another {minutes} minutes. You sign exactly this payment and nothing else.</p>
        </>
      )}
      {status}
      <p>
        <a href="#badge">My badge</a>
      </p>
    </Card>
  );
}

function Badge({ mine }: { mine: MyBadge }) {
  const { busy, run, status } = useTask();
  const [state, setState] = useState<OrgState | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [refused, setRefused] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    try {
      const { name, badge, accounts } = mine;
      const ids = Object.entries(accounts).map(([n, id]) => ({ name: n, id }));
      setState(await readOrg({ xlm: XLM, badges: [{ name, label: LABELS[name], id: badge }], accounts: ids }));
      setProblem(null);
    } catch (e) {
      setProblem(message(e));
    }
  }, [mine]);
  useEffect(() => {
    void refresh();
    const timer = setInterval(() => void refresh(), 6000);
    return () => clearInterval(timer);
  }, [refresh]);

  const forget = () => {
    if (!confirm('Forget this badge? This browser will not be able to approve as this person any more.')) return;
    forgetBadge();
    location.replace('#try');
  };

  if (!state) return <Card title="Your badge">{problem ?? 'Reading it from Testnet…'}</Card>;
  const [badge] = state.badges;
  const on = state.accounts.filter((a) => a.members.includes(badge.id));
  const works = badge.key === mine.passkey.address && !badge.revoked && !badge.pending;
  const refuse = () =>
    run('Waiting for you', async () => {
      const r = await cancelRecovery(payerOf(mine), signerOf(mine), badge.pending!.readyAt);
      setRefused(r.ok ? r.hash : null);
      if (!r.ok) throw new Error(`Testnet refused: ${r.reason}`);
      await refresh();
    });

  return (
    <Card title={LABELS[mine.name]}>
      <Standing badge={badge} mine={mine} />
      {badge.pending && badge.key === mine.passkey.address && !badge.revoked && (
        <button className="primary big" disabled={busy} onClick={refuse}>
          I still have this phone: refuse
        </button>
      )}
      {refused && works && (
        <p className="done">
          Refused. Your badge stays on this phone. <Mono href={expert.tx(refused)}>{refused}</Mono>
        </p>
      )}
      {status}
      <h2>On these accounts</h2>
      <ul className="plain">
        {on.map((a) => (
          <li key={a.id}>
            <b>{cap(a.name)}</b> {a.name === 'admin' ? 'one of its three admins' : `${xlm(a.balance)} XLM`}
          </li>
        ))}
      </ul>
      {works && <Ask mine={mine} accounts={on.map((a) => a.name).filter((n) => n !== 'admin')} onPaid={refresh} />}
      <p className="small">
        Badge <Mono href={expert.contract(badge.id)}>{badge.id}</Mono>, key{' '}
        <Mono href={expert.contract(mine.passkey.address)}>{mine.passkey.address}</Mono>
      </p>
      <button onClick={forget}>Forget this badge</button>
    </Card>
  );
}

function Standing({ badge, mine }: { badge: BadgeState; mine: MyBadge }) {
  if (badge.revoked) return <p className="refused">The org has revoked this badge. No account accepts it any more.</p>;
  if (badge.key !== mine.passkey.address)
    return <p className="refused">The badge has moved to another phone. This one can't approve any more.</p>;
  if (badge.pending) {
    return (
      <p className="refused">
        Two admins say you lost this phone. The badge is paused, and moves to a new phone after{' '}
        {new Date(badge.pending.readyAt * 1000).toLocaleTimeString()} unless you refuse.
      </p>
    );
  }
  return <p>Your badge is on this phone. Requests open here and wait for your fingerprint, face or PIN.</p>;
}

/** Start a payment from the phone: alone if the limit allows it. */
function Ask({ mine, accounts, onPaid }: { mine: MyBadge; accounts: string[]; onPaid: () => Promise<void> }) {
  const { busy, run, status } = useTask();
  const [chosen, setFrom] = useState<string | null>(null);
  const from = chosen && accounts.includes(chosen) ? chosen : accounts[0];
  const [amount, setAmount] = useState('30');
  const [outcome, setOutcome] = useState<{ result: Sent | Refused; request: string } | null>(null);
  if (accounts.length === 0) return null;
  const pay = () =>
    run('Waiting for you', async (say) => {
      setOutcome(null);
      const account = mine.accounts[from as keyof MyBadge['accounts']];
      const request = await requestPayment(account, mine.vendor, Number(amount), [signerOf(mine)]);
      say('Sending it to Testnet');
      setOutcome({ request, result: await submitRequest(payerOf(mine), request) });
      await onPaid();
    });
  return (
    <form
      className="ask"
      onSubmit={(e) => {
        e.preventDefault();
        void pay();
      }}
    >
      <h2>Pay the vendor</h2>
      <input
        type="number"
        aria-label="XLM"
        min="0.01"
        max="1000"
        step="0.01"
        value={amount}
        onChange={(e) => setAmount(e.target.value)}
      />{' '}
      XLM from{' '}
      <select aria-label="From" value={from} onChange={(e) => setFrom(e.target.value)}>
        {accounts.map((a) => (
          <option key={a} value={a}>
            {cap(a)}
          </option>
        ))}
      </select>{' '}
      <button disabled={busy || !(Number(amount) > 0)}>Pay</button>
      {status}
      {outcome && <Outcome {...outcome} />}
    </form>
  );
}
