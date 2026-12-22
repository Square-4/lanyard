// One org as Testnet sees it: people, team accounts, and what happened.
// The playground passes `actions` to put its controls into the same tables.
import type { ReactNode } from 'react';
import type { AccountState, BadgeState, Deployment, OrgState, Step } from 'lanyard-sdk';
import { Mono, Refusal, expert, short, xlm } from './ui';

export interface Actions {
  person: (b: BadgeState) => ReactNode;
  account: (a: AccountState) => ReactNode;
}

/** "Bob's 2nd phone", from the public list of each person's keys. */
function phoneName(d: Deployment, badge: BadgeState): string {
  if (badge.key.startsWith('C')) return 'passkey';
  const n = (d.phones[badge.name] ?? []).indexOf(badge.key) + 1;
  return n === 0 ? 'key' : n === 1 ? 'first phone' : n === 2 ? 'second phone' : `phone no. ${n}`;
}

function Status({ badge }: { badge: BadgeState }) {
  if (!badge.ownCode) return <span className="tag tag-bad">borrowed code, do not trust</span>;
  if (badge.revoked) return <span className="tag tag-bad">revoked</span>;
  if (badge.pending) {
    return (
      <>
        <span className="tag tag-wait">paused</span>
        <div className="small">
          moves to {short(badge.pending.newKey)} after {new Date(badge.pending.readyAt * 1000).toLocaleTimeString()}
        </div>
      </>
    );
  }
  return <span className="tag">active</span>;
}

function People({ dep, state, actions }: { dep: Deployment; state: OrgState; actions?: Actions }) {
  return (
    <section>
      <h2>People</h2>
      <div className="scroll">
        <table>
          <thead>
            <tr>
              <th>Person</th>
              <th>Badge</th>
              <th>Key it forwards to</th>
              <th>On accounts</th>
              <th>Status</th>
              {actions && <th>Do something</th>}
            </tr>
          </thead>
          <tbody>
            {state.badges.map((b) => (
              <tr key={b.id} className={b.revoked ? 'is-revoked' : ''}>
                <td>{b.label}</td>
                <td>
                  <Mono href={expert.contract(b.id)}>{b.id}</Mono>
                </td>
                <td>
                  {phoneName(dep, b)} <Mono href={expert.account(b.key)}>{b.key}</Mono>
                </td>
                <td className="cap">
                  {state.accounts
                    .filter((a) => a.members.includes(b.id))
                    .map((a) => a.name)
                    .join(', ') || '—'}
                </td>
                <td>
                  <Status badge={b} />
                </td>
                {actions && <td className="acts">{actions.person(b)}</td>}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </section>
  );
}

function Rule({ a }: { a: AccountState }) {
  if (a.dailyLimit === null) {
    return (
      <p className="rule">
        {a.largeThreshold} of {a.members.length} badges for everything.
      </p>
    );
  }
  const pct = a.dailyLimit > 0n ? Math.min(100, Number((a.spentToday * 100n) / a.dailyLimit)) : 100;
  return (
    <>
      <p className="rule">
        {a.threshold} badge{a.threshold > 1 ? 's' : ''} up to {xlm(a.dailyLimit)} XLM a day, {a.largeThreshold} above that and for
        anything else.
      </p>
      <div className="today">
        <div className="meter">
          <div className="meter-fill" style={{ width: `${pct}%` }} />
        </div>
        <span>
          {xlm(a.spentToday)} / {xlm(a.dailyLimit)} XLM today (UTC)
        </span>
      </div>
    </>
  );
}

function Accounts({ state, actions }: { state: OrgState; actions?: Actions }) {
  const badge = new Map(state.badges.map((b) => [b.id, b]));
  return (
    <section>
      <h2>Team accounts</h2>
      <div className="accounts">
        {state.accounts.map((a) => {
          const dead = a.members.some((m) => badge.get(m)?.revoked);
          return (
            <article key={a.id} className="account">
              <div className="account-head">
                <h3>{a.name}</h3>
                <Mono href={expert.contract(a.id)}>{a.id}</Mono>
              </div>
              <div className="balance">
                {xlm(a.balance)} <small>XLM</small>
              </div>
              <Rule a={a} />
              <div className="members">
                {a.members.map((m) => (
                  <span key={m} className={badge.get(m)?.revoked ? 'chip chip-dead' : 'chip'} title={m}>
                    {badge.get(m)?.label.split(' (')[0] ?? short(m)}
                  </span>
                ))}
              </div>
              {dead && (
                <p className="note">
                  The revoked badge is still listed: nobody has edited this account. It is refused all the same.
                </p>
              )}
              {state.badges[0]?.org === a.id && (
                <p className="note">The org's admins. Only this account can recover or revoke a badge, or edit an account.</p>
              )}
              {actions?.account(a)}
            </article>
          );
        })}
      </div>
    </section>
  );
}

export function StepResult({ step }: { step: Step }) {
  return step.ok && step.hash ? (
    <a className="mono" href={expert.tx(step.hash)} target="_blank" rel="noreferrer">
      tx {short(step.hash, 6)}
    </a>
  ) : (
    <Refusal reason={step.reason ?? 'unknown'} />
  );
}

function History({ steps, title }: { steps: Step[]; title: string }) {
  if (steps.length === 0) return null;
  return (
    <section>
      <h2>{title}</h2>
      <div className="scroll">
        <table className="log">
          <thead>
            <tr>
              <th>#</th>
              <th>Step</th>
              <th>Signed by</th>
              <th>Result</th>
            </tr>
          </thead>
          <tbody>
            {steps.map((s) => (
              <tr key={s.n}>
                <td className="num">{s.n}</td>
                <td>{s.title}</td>
                <td>{s.who}</td>
                <td>
                  <StepResult step={s} />
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <p className="sub">
        "Refused" means Testnet ran the contracts' checks on the signed call and they said no with that error, so there was no
        transaction to send.
      </p>
    </section>
  );
}

interface Props {
  dep: Deployment;
  state: OrgState;
  actions?: Actions;
  /** Show the latest step first. */
  newestFirst?: boolean;
}

export function OrgView({ dep, state, actions, newestFirst }: Props) {
  return (
    <>
      <People dep={dep} state={state} actions={actions} />
      <Accounts state={state} actions={actions} />
      <History
        steps={newestFirst ? [...dep.lifecycle].reverse() : dep.lifecycle}
        title={newestFirst ? 'What you did, latest first' : 'What happened, in order'}
      />
      <section className="foot">
        <div>
          <h4>Contract code</h4>
          <p>
            badge <span className="mono">{short(dep.wasmHashes.badge, 8)}</span>
            <br />
            team account <span className="mono">{short(dep.wasmHashes.teamAccount, 8)}</span>
          </p>
        </div>
        <div>
          <h4>This org</h4>
          <p>
            deployed {new Date(dep.createdAt).toUTCString().replace(' GMT', ' UTC')}
            <br />
            pays vendor <Mono href={expert.account(dep.vendor)}>{dep.vendor}</Mono>
          </p>
        </div>
        <div>
          <h4>Source</h4>
          <p>
            <a href="https://github.com/Square-4/lanyard">github.com/Square-4/lanyard</a>
            <br />
            Testnet only, unaudited.
          </p>
        </div>
      </section>
    </>
  );
}
