// "Try it": the visitor opens an org of their own on Testnet and runs it.
// The keys are made in this tab and live only in its memory. No wallet.
import { useEffect, useRef, useState } from 'react';
import { Keypair } from '@stellar/stellar-sdk';
import {
  type AccountName,
  type AccountState,
  type BadgeState,
  LABELS,
  NAMES,
  type Name,
  Org,
  type OrgState,
  type Refused,
  type Sent,
  type Signer,
  type Step,
  describe,
  paidIn,
  readOrg,
  requestPayment,
  toStep,
  txInLedger,
} from 'lanyard-sdk';
import badgeWasm from '../../deployments/wasm/lanyard_badge.wasm?url';
import teamAccountWasm from '../../deployments/wasm/lanyard_team_account.wasm?url';
import { OrgView, StepResult } from './OrgView';
import { Share } from './Share';
import { approveLink, inviteLink } from './device';
import { bytes, cap, message } from './ui';

/** Seconds of notice before a recovery takes effect. Long enough to see it. */
const RECOVERY_DELAY = 45;
const ADMINS: Name[] = ['alice', 'bob', 'carol'];

const list = (names: string[]) => names.map(cap).join(' + ');

/** Something to do with the org: a line for the log, and the call itself. */
interface Task {
  title: string;
  who: string;
  run: (org: Org) => Promise<Sent | Refused>;
  /** Shown while it runs, if it is not just a few seconds on the network. */
  wait?: string;
}

/** Two admins who can approve something about `target`: a badge can't vote on
 *  itself, and a revoked or paused one can't vote at all. */
function pickAdmins(state: OrgState, target?: Name): Name[] {
  const admin = state.accounts.find((a) => a.name === 'admin');
  return ADMINS.filter((n) => {
    const b = state.badges.find((x) => x.name === n);
    return n !== target && b && !b.revoked && !b.pending && admin?.members.includes(b.id);
  }).slice(-2);
}

const pay = (from: AccountName, amount: number, who: string, signers: (o: Org) => Signer[]): Task => ({
  title: `Pay ${amount} XLM from ${cap(from)}`,
  who,
  run: (o) => o.pay(from, signers(o), amount),
});

/** The phone Bob lost: his key until the recovery finishes, his old one after. */
const lostPhone = (o: Org): Signer => (o.data.people.bob.oldKeys.length ? o.oldPhone('bob') : o.signer('bob'));

interface Stop {
  text: string;
  task: Task;
  /** Needs Bob's own key, so it can't run here once his badge is on a real phone. */
  bobsKey?: boolean;
}

const TOUR: Stop[] = [
  {
    text: 'Dave pays a 25 XLM bill alone. It is within the daily limit.',
    task: pay('ops', 25, 'Dave', (o) => [o.signer('dave')]),
  },
  { text: 'Dave tries to pay 150 XLM alone. It is not.', task: pay('ops', 150, 'Dave', (o) => [o.signer('dave')]) },
  {
    text: 'Dave leaves. Two admins revoke one badge.',
    task: { title: "Revoke Dave's badge", who: 'Alice + Carol', run: (o) => o.revoke('dave', ['alice', 'carol']) },
  },
  { text: 'Dave tries Ops.', task: pay('ops', 5, 'Dave', (o) => [o.signer('dave')]) },
  {
    text: 'Dave tries Payroll. Same answer, from an account nobody touched.',
    task: pay('payroll', 5, 'Dave', (o) => [o.signer('dave')]),
  },
  {
    text: 'Bob loses his phone. Two admins start moving his badge to a new one.',
    task: {
      title: "Start moving Bob's badge to a new phone",
      who: 'Alice + Carol',
      run: (o) => o.startRecovery('bob', ['alice', 'carol']),
    },
  },
  {
    text: "The lost phone tries to pay. Bob's badge is already paused.",
    task: pay('ops', 10, "Bob's lost phone", (o) => [lostPhone(o)]),
    bobsKey: true,
  },
  {
    text: `When the ${RECOVERY_DELAY} seconds of notice are over, the badge moves to Bob's new phone.`,
    task: {
      title: "Finish Bob's recovery",
      who: 'anyone',
      run: (o) => o.finishRecovery('bob', { wait: true }),
      wait: 'waiting out the rest of the notice period',
    },
  },
  {
    text: "Bob's new phone pays a bill from Ops. Nobody has edited Ops.",
    task: pay('ops', 10, 'Bob', (o) => [o.signer('bob')]),
    bobsKey: true,
  },
];

interface Waiting {
  title: string;
  who: string;
  account: string;
  request: string;
}

export default function Playground() {
  const [org, setOrg] = useState<Org | null>(null);
  const [state, setState] = useState<OrgState | null>(null);
  const [progress, setProgress] = useState<string[]>([]);
  const [steps, setSteps] = useState<Step[]>([]);
  const [tour, setTour] = useState<Record<number, Step | 'skipped'>>({});
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  /** The link that lets someone be Bob on their own phone, once asked for. */
  const [invite, setInvite] = useState<string | null>(null);
  /** A payment waiting for approval on another device. */
  const [waiting, setWaiting] = useState<Waiting | null>(null);
  /** The code is off the screen. Its link still works, so keep watching. */
  const [hidden, setHidden] = useState(false);

  // Other devices act on this org too, so keep an eye on it while they can.
  const elsewhere = org?.isElsewhere('bob') ?? false;
  const watch = org !== null && busy === null && (invite !== null || elsewhere);
  useEffect(() => {
    if (!org || !watch) return;
    let stopped = false;
    const look = async () => {
      const now = await readOrg(describe(org, []));
      const ledger = waiting && (await paidIn(waiting.request));
      const hash = waiting && ledger && (await txInLedger(waiting.account, ledger));
      if (stopped) return;
      if (org.noticeKey('bob', now.badges.find((b) => b.name === 'bob')!.key)) setInvite(null);
      if (waiting && ledger && hash) {
        setSteps((s) => [...s, toStep(s.length + 1, waiting.title, waiting.who, { ok: true, hash, ledger })]);
        setWaiting(null);
      }
      setState(now);
    };
    // A failed look is not worth a message: the next one is seconds away.
    const timer = setInterval(() => void look().catch(() => {}), 4000);
    return () => {
      stopped = true;
      clearInterval(timer);
    };
  }, [org, watch, waiting]);

  /** Sign with the keys that are here and leave the rest to other devices. */
  async function ask(from: AccountName, amount: number, here: Signer[], who: string) {
    if (!org || busy) return;
    setError(null);
    setBusy('Preparing the request');
    try {
      const account = org.data.accounts[from];
      const request = await requestPayment(account, org.data.vendor.publicKey(), amount, here);
      setHidden(false);
      setWaiting({ title: `Pay ${amount} XLM from ${cap(from)}`, who, account, request });
    } catch (e) {
      setError(message(e));
    } finally {
      setBusy(null);
    }
  }

  /** A colleague on Ops asks for more than one person may pay. If Bob is the
   *  only one left on it, he gets a small one. */
  function askBob() {
    if (!org || !state) return;
    const members = state.accounts.find((a) => a.name === 'ops')!.members;
    const other = state.badges.find((b) => b.name !== 'bob' && members.includes(b.id) && !b.revoked && !b.pending)?.name as
      Name | undefined;
    void (other ? ask('ops', 150, [org.signer(other)], `${cap(other)} + Bob`) : ask('ops', 40, [], 'Bob'));
  }

  async function open() {
    setError(null);
    setProgress([]);
    setBusy('Opening your org');
    try {
      const [badge, teamAccount] = await Promise.all([bytes(badgeWasm), bytes(teamAccountWasm)]);
      const created = await Org.create({
        wasm: { badge, teamAccount },
        recoveryDelay: RECOVERY_DELAY,
        onProgress: (line) => setProgress((p) => [...p, line]),
      });
      setState(await readOrg(describe(created, [])));
      setOrg(created);
    } catch (e) {
      setError(`Could not open an org: ${message(e)}`);
    } finally {
      setBusy(null);
    }
  }

  /** What the network says now. Also catches a change whose answer got lost. */
  async function sync(org: Org) {
    const now = await readOrg(describe(org, []));
    for (const b of now.badges) org.noticeKey(b.name as Name, b.key);
    // An invitation carries Bob's key, so it has to follow when that changes.
    setInvite((shown) => shown && (org.isElsewhere('bob') ? null : inviteLink(org, 'bob')));
    setState(now);
  }

  async function run(task: Task, tourIndex?: number) {
    if (!org || busy) return;
    setError(null);
    setBusy(`${task.title}: ${task.wait ?? 'signing and sending to Testnet, a few seconds'}`);
    try {
      const step = toStep(steps.length + 1, task.title, task.who, await task.run(org));
      setSteps((s) => [...s, step]);
      if (tourIndex !== undefined) setTour((t) => ({ ...t, [tourIndex]: step }));
      await sync(org);
    } catch (e) {
      setError(message(e));
      await sync(org).catch(() => {});
    } finally {
      setBusy(null);
    }
  }

  if (!org || !state) return <Start busy={busy !== null} progress={progress} error={error} onOpen={open} />;

  const last = steps.at(-1);
  const next = TOUR.findIndex((_, i) => !(i in tour));
  const bob = state.badges.find((b) => b.name === 'bob')!;
  return (
    <>
      <section className="try">
        <div className="tour">
          <h2>A tour, one click at a time</h2>
          <ol>
            {TOUR.map((t, i) => (
              <li key={t.text} className={i === next ? 'is-next' : ''}>
                <span>
                  {t.text}
                  {i in tour && (
                    <span className="tour-result">
                      {tour[i] === 'skipped' ? <span className="small">skipped</span> : <StepResult step={tour[i]} />}
                    </span>
                  )}
                </span>
                {i === next && t.bobsKey && elsewhere && (
                  <button onClick={() => setTour((done) => ({ ...done, [i]: 'skipped' }))}>
                    Try it on the phone, then go on
                  </button>
                )}
                {i === next && !(t.bobsKey && elsewhere) && (
                  <button className="primary" disabled={busy !== null} onClick={() => run(t.task, i)}>
                    Do it
                  </button>
                )}
              </li>
            ))}
          </ol>
          {next === -1 && (
            <p className="sub">
              That's the tour. Now the part that keeps the admins honest: press <b>Lost phone</b> on Carol, as if Alice and Bob
              wanted her badge, then <b>Carol refuses</b>.
            </p>
          )}
        </div>
        <PayForm org={org} busy={busy !== null} onPay={run} onAsk={ask} />
      </section>
      <RealPhone
        bob={bob}
        elsewhere={elsewhere}
        invite={hidden ? null : invite}
        waiting={hidden ? null : waiting}
        busy={busy !== null}
        onInvite={() => {
          setInvite(inviteLink(org, 'bob'));
          setHidden(false);
        }}
        onAsk={askBob}
        onHide={() => setHidden(true)}
      />

      <OrgView
        dep={describe(org, steps)}
        state={state}
        newestFirst
        actions={{
          person: (b) => <PersonActions badge={b} org={org} state={state} busy={busy !== null} onRun={run} />,
          account: (a) => <MemberActions account={a} state={state} busy={busy !== null} onRun={run} />,
        }}
      />

      <div className="status" role="status">
        {busy ? (
          <>
            <span className="spin" /> {busy}…
          </>
        ) : error ? (
          <span className="refused">{error}</span>
        ) : last ? (
          <>
            {last.title} ({last.who}): {last.ok && 'done, '}
            <StepResult step={last} />
          </>
        ) : (
          'Your org is live on Testnet. Follow the tour, or do whatever you like.'
        )}
      </div>
    </>
  );
}

function Start(p: { busy: boolean; progress: string[]; error: string | null; onOpen: () => void }) {
  const [seconds, setSeconds] = useState(0);
  useEffect(() => {
    if (!p.busy) return;
    const started = Date.now();
    const t = setInterval(() => setSeconds(Math.round((Date.now() - started) / 1000)), 1000);
    return () => clearInterval(t);
  }, [p.busy]);
  return (
    <section className="start">
      <p>
        Opens a new org on Testnet for you: four people with a badge each, an admin account, and two team accounts with 1,000 test
        XLM. Then you pay bills, let someone go and lose a phone, and watch what the network allows. No wallet and no sign-up. The
        keys are made in this tab and forgotten when you close it.
      </p>
      <button className="primary big" onClick={p.onOpen} disabled={p.busy}>
        {p.busy ? `Opening your org… ${seconds} s` : p.error ? 'Try again' : 'Open an org (about 45 seconds)'}
      </button>
      {p.busy && (
        <ul className="progress">
          {p.progress.map((line, i) => (
            <li key={line} className={i === p.progress.length - 1 ? 'now' : ''}>
              {line}
            </li>
          ))}
        </ul>
      )}
      {p.error && <div className="error">{p.error}</div>}
    </section>
  );
}

interface RealPhoneProps {
  bob: BadgeState;
  elsewhere: boolean;
  invite: string | null;
  waiting: Waiting | null;
  busy: boolean;
  onInvite: () => void;
  onAsk: () => void;
  onHide: () => void;
}

/** Take Bob's badge out of this tab and onto a real phone, and approve there. */
function RealPhone({ bob, elsewhere, invite, waiting, busy, onInvite, onAsk, onHide }: RealPhoneProps) {
  const link = waiting ? approveLink(waiting.request) : invite;
  const usable = !bob.revoked && bob.pending === null;
  return (
    <section className="real-phone">
      <div>
        <h2>With a real phone</h2>
        {waiting ? (
          <>
            <p className="lead">{waiting.title}: waiting for Bob</p>
            <p>Scan this with the phone that has Bob's badge, and approve it there. This page notices when it is paid.</p>
          </>
        ) : elsewhere ? (
          <>
            <p className="lead">Bob's badge is on your phone now.</p>
            <p>
              Ask for a payment and approve it there. Or press <b>Lost phone</b> on Bob below, as if the admins wanted his badge,
              and refuse on the phone.
            </p>
          </>
        ) : (
          <>
            <p className="lead">Be Bob on your own phone.</p>
            <p>
              {invite
                ? 'Scan the code with your phone. It works once: taking the badge replaces the key in the link.'
                : 'Scan a code, and approve payments with your fingerprint or face. No app, no wallet.'}
            </p>
          </>
        )}
        {link ? (
          <button onClick={onHide}>Hide the code</button>
        ) : (
          <button className="primary" disabled={busy || !usable} onClick={elsewhere ? onAsk : onInvite}>
            {elsewhere ? 'Ask Bob to approve a payment' : 'Show the code'}
          </button>
        )}
      </div>
      {link && <Share key={link} link={link} what={waiting ? 'A payment to approve' : "Take Bob's badge"} />}
    </section>
  );
}

interface PayFormProps {
  org: Org;
  busy: boolean;
  onPay: (t: Task) => void;
  onAsk: (from: AccountName, amount: number, here: Signer[], who: string) => void;
}

function PayForm({ org, busy, onPay, onAsk }: PayFormProps) {
  const [from, setFrom] = useState<AccountName>('ops');
  const [amount, setAmount] = useState('40');
  // Who signs, and with which of their phones (0 is today's).
  const [signing, setSigning] = useState<Partial<Record<Name, number>>>({ bob: 0 });
  const value = Number(amount);
  const names = NAMES.filter((n) => signing[n] !== undefined);
  const away = names.filter((n) => !signing[n] && org.isElsewhere(n));

  const submit = () => {
    const who = names.map((n) => (signing[n] ? `${cap(n)}'s old phone` : cap(n))).join(' + ');
    if (away.length > 0) {
      const here = names.filter((n) => !away.includes(n)).map((n) => org.signer(n));
      return onAsk(from, value, here, who);
    }
    onPay(
      pay(from, value, who, (o) =>
        names.map((n) => {
          const p = o.data.people[n];
          return { badge: p.badge, key: [p.key, ...p.oldKeys][signing[n]!] };
        }),
      ),
    );
  };

  return (
    <form
      className="pay"
      onSubmit={(e) => {
        e.preventDefault();
        submit();
      }}
    >
      <h2>Or pay someone yourself</h2>
      <label>
        From
        <select value={from} onChange={(e) => setFrom(e.target.value as AccountName)}>
          <option value="ops">Ops</option>
          <option value="payroll">Payroll</option>
        </select>
      </label>
      <label>
        XLM
        <input type="number" min="0.01" max="1000" step="0.01" value={amount} onChange={(e) => setAmount(e.target.value)} />
      </label>
      <fieldset>
        <legend>Signed by</legend>
        {NAMES.map((n) => (
          <div key={n} className="signer">
            <label>
              <input
                type="checkbox"
                checked={signing[n] !== undefined}
                onChange={(e) => setSigning((s) => ({ ...s, [n]: e.target.checked ? 0 : undefined }))}
              />
              {LABELS[n]}
              {org.isElsewhere(n) && ', on their phone'}
            </label>
            {signing[n] !== undefined && org.data.people[n].oldKeys.length > 0 && (
              <select
                aria-label={`Which of ${cap(n)}'s phones`}
                value={signing[n]}
                onChange={(e) => setSigning((s) => ({ ...s, [n]: Number(e.target.value) }))}
              >
                <option value={0}>current phone</option>
                {org.data.people[n].oldKeys.map(
                  (k, i) =>
                    k instanceof Keypair && (
                      <option key={k.publicKey()} value={i + 1}>
                        {i === 0 ? 'previous phone' : `phone before that (${i + 1})`}
                      </option>
                    ),
                )}
              </select>
            )}
          </div>
        ))}
      </fieldset>
      <button disabled={busy || names.length === 0 || !(value > 0)}>
        {away.length > 0 ? 'Ask for approval' : 'Sign and pay the vendor'}
      </button>
    </form>
  );
}

interface ActionProps {
  state: OrgState;
  busy: boolean;
  onRun: (t: Task) => void;
}

function PersonActions({ badge, org, state, busy, onRun }: ActionProps & { badge: BadgeState; org: Org }) {
  const now = useNow(badge.pending !== null);
  const name = badge.name as Name;
  if (badge.revoked) return <span className="small">Final. There is no un-revoke.</span>;
  const admins = pickAdmins(state, name);
  const by = list(admins);
  const off = busy || admins.length < 2;
  const whose = `${cap(name)}'s`;
  const away = org.isElsewhere(name);
  const revoke = (
    <button
      disabled={off}
      title={`Signed by ${by}`}
      onClick={() => onRun({ title: `Revoke ${whose} badge`, who: by, run: (o) => o.revoke(name, admins) })}
    >
      Revoke
    </button>
  );
  if (badge.pending) {
    const left = Math.max(0, Math.ceil(badge.pending.readyAt - now / 1000));
    return (
      <>
        <button
          disabled={busy}
          onClick={() => onRun({ title: `Finish ${whose} recovery`, who: 'anyone', run: (o) => o.finishRecovery(name) })}
        >
          Finish{left > 0 ? ` (in ${left} s)` : ''}
        </button>
        <button
          disabled={busy || away}
          title={away ? `${cap(name)} can refuse on their own phone` : undefined}
          onClick={() =>
            onRun({ title: `Refuse the recovery of ${whose} badge`, who: cap(name), run: (o) => o.cancelRecovery(name) })
          }
        >
          {cap(name)} refuses
        </button>
        {revoke}
      </>
    );
  }
  return (
    <>
      <button
        disabled={busy || away}
        title={away ? 'The badge is on their own phone' : `Signed by ${cap(name)}'s current phone and the new one`}
        onClick={() => onRun({ title: `Move ${whose} badge to a new phone`, who: cap(name), run: (o) => o.rotate(name) })}
      >
        New phone
      </button>
      <button
        disabled={off}
        title={`Signed by ${by}`}
        onClick={() =>
          onRun({ title: `Start moving ${whose} badge to a new phone`, who: by, run: (o) => o.startRecovery(name, admins) })
        }
      >
        Lost phone
      </button>
      {revoke}
    </>
  );
}

function MemberActions({ account, state, busy, onRun }: ActionProps & { account: AccountState }) {
  const admins = pickAdmins(state);
  if (account.name === 'admin') return null;
  const to = account.name as AccountName;
  const off = busy || admins.length < 2;
  const has = (n: Name) => account.members.includes(state.badges.find((b) => b.name === n)!.id);
  return (
    <div className="edit">
      <select
        aria-label={`Change who is on ${account.name}`}
        value=""
        disabled={off}
        onChange={(e) => {
          const n = e.target.value as Name;
          const [title, method] = has(n)
            ? ([`Take ${cap(n)} off ${cap(to)}`, 'removeMember'] as const)
            : ([`Put ${cap(n)} on ${cap(to)}`, 'addMember'] as const);
          onRun({ title, who: list(admins), run: (o) => o[method](to, n, admins) });
        }}
      >
        <option value="" disabled>
          Admins change who is on it…
        </option>
        {NAMES.map((n) => (
          <option key={n} value={n}>
            {has(n) ? `Remove ${cap(n)}` : `Add ${cap(n)}`}
          </option>
        ))}
      </select>
    </div>
  );
}

/** The time, ticking once a second while `active`. */
function useNow(active: boolean): number {
  const [now, setNow] = useState(Date.now);
  const timer = useRef<ReturnType<typeof setInterval>>();
  useEffect(() => {
    if (!active) return;
    setNow(Date.now());
    timer.current = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer.current);
  }, [active]);
  return now;
}
