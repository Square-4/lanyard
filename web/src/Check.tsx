// "Check a key": the problem on real accounts. Reads Stellar's main network
// and signs nothing.
import { type FormEvent, useState } from 'react';
import { type KeyReport, checkKey } from 'lanyard-sdk';
import { message, short } from './ui';

/** A signer on 11 of the 12 accounts at https://stellar.org/foundation/mandate */
const EXAMPLE = 'GBZ3ZDKQAU2WDQA36OAPTOPQRZTSKTNEI6BERUBZRWS4GCIZJPXRUSVQ';
const people = (n: number) => (n === 1 ? '1 other signer' : `${n} other signers`);

export function Check() {
  const [key, setKey] = useState('');
  const [report, setReport] = useState<KeyReport | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function look(k: string) {
    setKey(k);
    setBusy(true);
    setError(null);
    setReport(null);
    try {
      setReport(await checkKey(k));
    } catch (e) {
      setError(message(e));
    } finally {
      setBusy(false);
    }
  }
  const submit = (e: FormEvent) => {
    e.preventDefault();
    void look(key.trim());
  };

  return (
    <>
      <section className="start">
        <p>
          Someone is leaving, or lost their phone. Which shared accounts would still accept their key? Paste their{' '}
          <b>public</b> key to find out. This looks at real accounts on Stellar's main network. It only reads, and it signs
          nothing.
        </p>
        <form className="check" onSubmit={submit}>
          <input
            aria-label="Public key"
            placeholder="G…"
            value={key}
            onChange={(e) => setKey(e.target.value)}
            spellCheck={false}
            autoComplete="off"
          />
          <button className="primary" disabled={busy || key.trim() === ''}>
            {busy ? 'Looking…' : 'Check'}
          </button>
        </form>
        <p className="sub">
          No key at hand?{' '}
          <button disabled={busy} onClick={() => void look(EXAMPLE)}>
            Use an example
          </button>{' '}
          It signs for most of the accounts the Stellar Development Foundation{' '}
          <a href="https://stellar.org/foundation/mandate">publishes</a>.
        </p>
      </section>
      {error && (
        <div className="error" role="alert">
          {error}
        </div>
      )}
      {report && <Report report={report} />}
    </>
  );
}

function Report({ report: { shared, more } }: { report: KeyReport }) {
  if (shared.length === 0) {
    return (
      <p className="lead" role="status">
        No shared account accepts this key. Nothing to clean up.
      </p>
    );
  }
  const alone = shared.filter((h) => h.paysAlone).length;
  const stuck = shared.filter((h) => h.stuck).length;
  const one = shared.length === 1 && !more;
  return (
    <section>
      <p className="lead" role="status">
        {more && 'More than '}
        {shared.length} shared account{one ? ' still accepts' : 's still accept'} this key.
      </p>
      <p>
        {one
          ? 'To remove it, enough of the other signers have to approve a change to that account.'
          : "To remove it, each of them has to be changed, and each change needs enough of that account's other signers. " +
            'If the accounts listed badges instead, it would be one change.'}
        {alone > 0 && ` On ${alone} of them, this key can pay without anyone else.`}
        {stuck > 0 && ` On ${stuck}, the others can't remove it without its own signature.`}
      </p>
      <div className="scroll">
        <table>
          <thead>
            <tr>
              <th>Account</th>
              <th>What this key can do</th>
              <th>Can the others remove it?</th>
            </tr>
          </thead>
          <tbody>
            {shared.map((h) => (
              <tr key={h.account}>
                <td>
                  <a
                    className="mono"
                    href={`https://stellar.expert/explorer/public/account/${h.account}`}
                    target="_blank"
                    rel="noreferrer"
                    title={h.account}
                  >
                    {short(h.account, 8)}
                  </a>
                </td>
                <td>
                  {h.paysAlone ? <span className="refused">pay alone</span> : `${h.weight} of the ${h.toPay} a payment needs`}
                </td>
                <td>
                  {h.stuck ? (
                    <span className="refused">
                      no, {people(h.others)} have {h.othersWeight} of the {h.toEdit} it takes
                    </span>
                  ) : (
                    `yes, with ${h.toEdit} of the ${h.othersWeight} that ${people(h.others)} have`
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <p className="sub">
        The numbers are signing weights, which often count one per person. The ledger doesn't say who holds a key, so some of
        these may be services or devices. Only classic accounts are here, not smart contract accounts. Lanyard itself runs on
        Testnet only.
      </p>
    </section>
  );
}
