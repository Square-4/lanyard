// How common is one key on many shared accounts?
//
//   node scripts/shared-keys.mjs
//
// Takes the organisations' accounts in stellar.expert's public directory, reads
// their signers from Horizon, and counts the other shared accounts on mainnet
// that accept each of those keys. Read only. Takes one to four minutes, depending on how
// busy the public servers are.
//
// "Shared" means at least two keys can sign. A key found on a full page of 200
// accounts is left out: that is a wallet service co-signing for its customers.
//
// The money part leaves out the Stellar Development Foundation's own keys, whose
// billions of XLM would hide everyone else. "Alone" means the key's weight reaches
// the account's threshold for payments, so nobody else has to sign.
import { writeFileSync } from 'node:fs';

const DIRECTORY = 'https://api.stellar.expert/explorer/directory';
const HORIZON = 'https://horizon.stellar.org';
const KINDS = ['exchange', 'anchor', 'issuer', 'wallet', 'custodian', 'application', 'defi', 'infra', 'airdrop', 'sdf'];
const SKIP = ['malicious', 'unsafe', 'personal'];
const PAGE = 200;
const USDC = 'GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN';
const MANY = 3;

async function get(url) {
  for (let attempt = 1; ; attempt++) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(30_000) });
      if (res.status === 404) return null;
      if (res.ok) return await res.json();
      throw new Error(`${res.status} from ${url}`);
    } catch (e) {
      if (attempt === 6) throw e;
      await new Promise((r) => setTimeout(r, attempt * 3000));
    }
  }
}

/** Run `job` on every item, a few at a time: these are free public servers. */
async function each(items, job) {
  const results = new Map();
  const queue = [...items];
  const worker = async () => {
    for (let item = queue.shift(); item !== undefined; item = queue.shift()) results.set(item, await job(item));
  };
  await Promise.all(Array.from({ length: 6 }, worker));
  return results;
}

const active = (account) => account.signers.filter((s) => s.weight > 0 && s.type === 'ed25519_public_key').map((s) => s.key);
const isShared = (account) => active(account).length > 1;
const paysAlone = (account, key) =>
  key !== account.id && account.signers.find((s) => s.key === key).weight >= Math.max(1, account.thresholds.med_threshold);

function held(accounts) {
  const sum = (match) =>
    Math.round(accounts.reduce((total, a) => total + Number(a.balances.find(match)?.balance ?? 0), 0));
  return {
    accounts: accounts.length,
    xlm: sum((b) => b.asset_type === 'native'),
    usdc: sum((b) => b.asset_code === 'USDC' && b.asset_issuer === USDC),
  };
}

async function listed(kind) {
  const found = [];
  for (let cursor = ''; ; ) {
    const page = await get(`${DIRECTORY}?tag[]=${kind}&sort=address&order=asc&limit=${PAGE}&cursor=${cursor}`);
    const records = page._embedded.records;
    found.push(...records.filter((r) => r.address.startsWith('G') && !r.tags.some((t) => SKIP.includes(t))));
    if (records.length < PAGE) return found.map((r) => r.address);
    cursor = records.at(-1).paging_token;
  }
}

const addresses = new Set([...(await each(KINDS, listed)).values()].flat());
const accounts = [...(await each(addresses, (a) => get(`${HORIZON}/accounts/${a}`))).values()].filter(Boolean);
const shared = accounts.filter(isShared);
console.log(`${accounts.length} live accounts in the directory, ${shared.length} of them shared`);

// Master keys count as well: some of them also sign for other accounts.
const keys = new Set(shared.flatMap(active));
const holdings = await each(keys, async (key) => {
  const records = (await get(`${HORIZON}/accounts?signer=${key}&limit=${PAGE}`))._embedded.records;
  return { service: records.length === PAGE, on: records.filter((r) => isShared(r) && active(r).includes(key)) };
});

const counts = [...holdings.values()].filter((h) => !h.service).map((h) => h.on.length);

const foundation = new Set(await listed('sdf'));
const foundationKeys = new Set(accounts.filter((a) => foundation.has(a.id)).flatMap(active));
const reused = [...holdings].filter(([key, h]) => !h.service && h.on.length >= MANY && !foundationKeys.has(key));
const unique = (list) => [...new Map(list.map((a) => [a.id, a])).values()];
const alone = reused.map(([key, h]) => h.on.filter((a) => paysAlone(a, key))).filter((on) => on.length > 0);

const summary = {
  date: new Date().toISOString().slice(0, 10),
  listedAccounts: accounts.length,
  sharedAccounts: shared.length,
  keys: counts.length,
  serviceKeysLeftOut: keys.size - counts.length,
  keysOnAtLeast: Object.fromEntries([2, 3, 5, 10, 25].map((n) => [n, counts.filter((c) => c >= n).length])),
  mostAccountsOneKeyIsOn: Math.max(...counts),
  withoutFoundation: {
    [`keysOnAtLeast${MANY}`]: reused.length,
    canSignFor: held(unique(reused.flatMap(([, h]) => h.on))),
    keysThatPayAlone: alone.length,
    canPayAloneFrom: held(unique(alone.flat())),
  },
};
console.log(summary);
writeFileSync(new URL('../docs/shared-keys.json', import.meta.url), `${JSON.stringify(summary, null, 2)}\n`);
