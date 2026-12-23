import { useCallback, useEffect, useState } from 'react';
import { type Deployment, type OrgState, readOrg } from 'lanyard-sdk';
import { Check } from './Check';
import { OrgView } from './OrgView';
import { Phone, phoneRoute } from './Phone';
import Playground from './Playground';
import { isLocal } from './ui';

type View = 'reference' | 'last' | 'try' | 'check';

const viewFromUrl = (): View => {
  if (location.hash === '#try') return 'try';
  if (location.hash === '#check') return 'check';
  return new URLSearchParams(location.search).get('run') === 'last' ? 'last' : 'reference';
};

export default function App() {
  const [view, setView] = useState<View>(viewFromUrl);
  const [phone, setPhone] = useState(() => phoneRoute(location.hash));
  // Once opened, the visitor's org stays mounted: its keys exist nowhere else.
  const [tried, setTried] = useState(view === 'try' && !phone);
  useEffect(() => {
    const onChange = () => {
      setView(viewFromUrl());
      setPhone(phoneRoute(location.hash));
    };
    addEventListener('hashchange', onChange);
    return () => removeEventListener('hashchange', onChange);
  }, []);
  useEffect(() => {
    if (view === 'try') setTried(true);
  }, [view]);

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
          <span className="dot" /> {view === 'check' && !phone ? 'Stellar mainnet, read only' : 'Stellar Testnet'}
        </div>
      </header>

      {phone && <Phone route={phone} />}
      <div hidden={phone !== null}>
        <section className="intro">
          <h1>Someone leaves the team. Revoke one badge, and every account refuses them.</h1>
          <p>
            Shared accounts usually keep a list of everyone's keys, so every change of people or phones has to be made on each of
            them. With Lanyard, each person has one <b>badge</b> contract. Team accounts list badges and ask them for approval,
            and the badge asks the person's current key (Protocol 27 delegated auth, CAP-71). So these things happen once:
          </p>
          <ul className="once">
            <li>
              <b>Leaving</b> Two admins revoke the badge. Every account refuses it from that ledger on, and nobody has to edit
              them.
            </li>
            <li>
              <b>Lost phone</b> Two admins start a recovery. The badge pauses at once and moves to a new key after a notice
              period, in which the person can say no.
            </li>
            <li>
              <b>New phone</b> The person moves their badge to the new key. Every account follows, and none accepts the old key.
            </li>
          </ul>
        </section>

        <nav className="tabs">
          <a href="#org" className={view !== 'try' && view !== 'check' ? 'on' : ''}>
            {view === 'last' ? 'Your local run' : 'Reference org'}
          </a>
          <a href="#try" className={view === 'try' ? 'on' : ''}>
            Try it yourself
          </a>
          <a href="#check" className={view === 'check' ? 'on' : ''}>
            Check a real key
          </a>
        </nav>

        {tried && (
          <div hidden={view !== 'try'}>
            <Playground />
          </div>
        )}
        {view === 'check' && !phone && <Check />}
        {view !== 'try' && view !== 'check' && !phone && <RecordedOrg key={view} run={view} />}
      </div>
    </div>
  );
}

/** An org the CLI demo ran, from its public record plus live Testnet state. */
function RecordedOrg({ run }: { run: 'reference' | 'last' }) {
  const [dep, setDep] = useState<Deployment | null>(null);
  const [state, setState] = useState<OrgState | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);

  const refresh = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const r = await fetch(run === 'last' ? './last-run.json' : './testnet.json', { cache: 'no-store' });
      if (!r.ok || !r.headers.get('content-type')?.includes('json')) {
        throw new Error(run === 'last' ? 'no local run yet, do `npm run demo` first' : 'testnet.json is missing');
      }
      const d: Deployment = await r.json();
      setState(await readOrg(d));
      setDep(d);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setLoading(false);
    }
  }, [run]);
  useEffect(() => void refresh(), [refresh]);

  return (
    <>
      <p className="sub">
        {run === 'last'
          ? 'Your own run of `npm run demo`. '
          : 'The org from the README, taken through its life by `npm run demo`. '}
        People and accounts are read from Testnet now
        {state && `, at ledger ${state.ledger.toLocaleString()}`}. The history is the run's log, with a transaction for every
        entry that went through.{' '}
        <button onClick={refresh} disabled={loading}>
          {loading ? 'Reading…' : 'Read again'}
        </button>{' '}
        {run === 'last' ? <a href="?">See the reference org</a> : isLocal && <a href="?run=last">See your local run</a>}
      </p>
      {error && <div className="error">Could not show this org: {error}</div>}
      {dep && state && <OrgView dep={dep} state={state} />}
    </>
  );
}
