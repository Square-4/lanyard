import { useCallback, useEffect, useMemo, useState } from 'react';
import { type AccountState, type BadgeState, type Deployment, expert, loadDeployment, loadState, short, xlm } from './chain';

const REPO = 'https://github.com/Square-4/lanyard';
// Your own run (`npm run demo`) only exists on your machine, so only link to it there.
const isLocal = ['localhost', '127.0.0.1'].includes(location.hostname);

function keyName(d: Deployment, g: string): string {
  const entry = Object.entries(d.keys).find(([, v]) => v === g);
  if (!entry) return short(g);
  const [k] = entry;
  const person = k.replace(/NewPhone$/, '');
  const cap = person.charAt(0).toUpperCase() + person.slice(1);
  return k.endsWith('NewPhone') ? `${cap}'s new phone` : `${cap}'s first phone`;
}

function Mono({ children, href }: { children: string; href?: string }) {
  return href ? (
    <a className="mono" href={href} target="_blank" rel="noreferrer" title={children}>
      {short(children, 5)}
    </a>
  ) : (
    <span className="mono" title={children}>
      {short(children, 5)}
    </span>
  );
}

function Meter({ used, limit }: { used: bigint; limit: bigint }) {
  const pct = limit > 0n ? Math.min(100, Number((used * 1000n) / limit) / 10) : 100;
  return (
    <div className="meter" aria-label={`${xlm(used)} of ${xlm(limit)} XLM used today`}>
      <div className="meter-fill" style={{ width: `${pct}%` }} />
    </div>
  );
}

export default function App() {
  const run: 'reference' | 'last' = new URLSearchParams(location.search).get('run') === 'last' ? 'last' : 'reference';
  const [dep, setDep] = useState<Deployment | null>(null);
  const [state, setState] = useState<{ badges: BadgeState[]; accounts: AccountState[]; ledger: number } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);

  const refresh = useCallback(async (d: Deployment) => {
    setLoading(true);
    setError(null);
    try {
      setState(await loadState(d));
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    loadDeployment(run)
      .then((d) => {
        setDep(d);
        return refresh(d);
      })
      .catch((e) => setError(e instanceof Error ? e.message : String(e)));
  }, [run, refresh]);

  const badgeLabel = useMemo(() => {
    const m = new Map<string, string>();
    dep?.badges.forEach((b) => m.set(b.id, b.label.split(' (')[0]));
    return m;
  }, [dep]);
  const revoked = useMemo(() => new Set(state?.badges.filter((b) => b.revoked).map((b) => b.id)), [state]);

  return (
    <div className="page">
      <header className="top">
        <div className="brand">
          <svg width="22" height="26" viewBox="0 0 32 36" aria-hidden="true">
            <path d="M9 2v11a7 7 0 0 0 14 0V2" fill="none" stroke="var(--strap)" strokeWidth="3" />
            <rect x="9" y="18" width="14" height="16" rx="2" fill="var(--ink)" />
            <rect x="12" y="22" width="8" height="2" fill="var(--paper)" />
          </svg>
          <span>Lanyard</span>
        </div>
        <div className="net">
          <span className="dot" /> Stellar Testnet · read-only
          {state && <span className="ledger">ledger {state.ledger.toLocaleString()}</span>}
          {dep && (
            <button onClick={() => refresh(dep)} disabled={loading}>
              {loading ? 'Reading…' : 'Refresh'}
            </button>
          )}
        </div>
      </header>

      <section className="intro">
        <h1>Team accounts that trust people, not keys.</h1>
        <p>
          Each person has one <b>badge</b> contract. Team accounts list badges, never keys, and approve a payment by delegating to
          the badges attached to it (Protocol 27 delegated auth, CAP-71). The badge then delegates to the person's current key. So
          the things that usually mean editing every account happen once:
        </p>
        <ul className="once">
          <li>
            <b>New phone</b> The person rotates their badge's key. Every account accepts the new key, and none accepts the old
            one.
          </li>
          <li>
            <b>Lost phone</b> Two admins recover the badge to a new key. Same effect, without the old key.
          </li>
          <li>
            <b>Leaving</b> Two admins revoke the badge. Every account refuses it from that ledger on, even accounts nobody has
            edited yet.
          </li>
        </ul>
        <p className="sub">
          {run === 'last' ? 'Your own run from `npm run demo`. ' : 'The reference org from the README. '}
          Live state is read from Testnet each time you load or refresh. The history comes from the run's log, and each entry
          links to its transaction.
          {run === 'last' ? (
            <>
              {' '}
              <a href="?">View the reference org</a>
            </>
          ) : isLocal ? (
            <>
              {' '}
              <a href="?run=last">View your local run</a>
            </>
          ) : null}
        </p>
      </section>

      {error && <div className="error">Could not read Testnet: {error}</div>}

      {dep && state && (
        <>
          <section>
            <h2>People</h2>
            <div className="scroll">
              <table>
                <thead>
                  <tr>
                    <th>Person</th>
                    <th>Badge</th>
                    <th>Current key</th>
                    <th>Key version</th>
                    <th>On accounts</th>
                    <th>Status</th>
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
                        {keyName(dep, b.key)} <Mono href={expert.account(b.key)}>{b.key}</Mono>
                      </td>
                      <td className="num">v{b.keyVersion}</td>
                      <td>
                        {state.accounts
                          .filter((a) => a.members.includes(b.id))
                          .map((a) => a.name)
                          .join(', ') || '—'}
                      </td>
                      <td>{b.revoked ? <span className="tag tag-bad">revoked</span> : <span className="tag">active</span>}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </section>

          <section>
            <h2>Team accounts</h2>
            <div className="accounts">
              {state.accounts.map((a) => (
                <article key={a.id} className="account">
                  <div className="account-head">
                    <h3>{a.name}</h3>
                    <Mono href={expert.contract(a.id)}>{a.id}</Mono>
                  </div>
                  <div className="balance">
                    {xlm(a.balance)} <small>XLM</small>
                  </div>
                  <p className="rule">
                    {a.dailyLimit != null ? (
                      <>
                        {a.threshold} badge{a.threshold > 1 ? 's' : ''} up to {xlm(a.dailyLimit)} XLM a day, {a.largeThreshold}{' '}
                        above that and for anything else.
                      </>
                    ) : (
                      <>
                        {a.largeThreshold} of {a.members.length} badges for everything.
                      </>
                    )}
                  </p>
                  {a.dailyLimit != null && (
                    <div className="today">
                      <Meter used={a.spentToday} limit={a.dailyLimit} />
                      <span>
                        {xlm(a.spentToday)} / {xlm(a.dailyLimit)} XLM today (UTC)
                      </span>
                    </div>
                  )}
                  <div className="members">
                    {a.members.map((m) => (
                      <span
                        key={m}
                        className={`chip ${revoked.has(m) ? 'chip-dead' : ''}`}
                        title={revoked.has(m) ? `${m}\nRevoked: still listed here, but this account refuses it.` : m}
                      >
                        {badgeLabel.get(m) ?? short(m)}
                      </span>
                    ))}
                  </div>
                  {a.members.some((m) => revoked.has(m)) && (
                    <p className="note">
                      A revoked badge is still listed here because nobody has edited this account. It is refused all the same.
                    </p>
                  )}
                  {dep.badges.length > 0 && state.badges[0]?.org === a.id && (
                    <p className="note">
                      The org's admin account. Only it can recover or revoke a badge, and change who is on any account.
                    </p>
                  )}
                </article>
              ))}
            </div>
          </section>

          <section>
            <h2>What happened, in order</h2>
            <div className="scroll">
              <table className="log">
                <thead>
                  <tr>
                    <th>#</th>
                    <th>Step</th>
                    <th>Approved by</th>
                    <th>Result</th>
                  </tr>
                </thead>
                <tbody>
                  {dep.lifecycle.map((s) => (
                    <tr key={s.n}>
                      <td className="num">{s.n}</td>
                      <td>{s.title}</td>
                      <td>{s.who}</td>
                      <td>
                        {s.ok && s.hash ? (
                          <a className="mono" href={expert.tx(s.hash)} target="_blank" rel="noreferrer">
                            tx {short(s.hash, 6)}
                          </a>
                        ) : (
                          <span className="refused">refused · {s.reason}</span>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <p className="sub">
              "Refused" means the network would not authorize the call: the Testnet RPC ran the account's and badges' checks in
              simulation and returned that contract error, so no transaction was sent. The same refusals are covered by the
              contract tests.
            </p>
          </section>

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
              <h4>This run</h4>
              <p>
                deployed {new Date(dep.createdAt).toUTCString().replace(' GMT', ' UTC')}
                <br />
                vendor <Mono href={expert.account(dep.vendor)}>{dep.vendor}</Mono>
              </p>
            </div>
            <div>
              <h4>Source</h4>
              <p>
                <a href={REPO}>{REPO.replace('https://', '')}</a>
                <br />
                Testnet only, unaudited.
              </p>
            </div>
          </section>
        </>
      )}
      {!state && !error && <p className="sub">Reading the org from Testnet…</p>}
    </div>
  );
}
