# Lanyard

**Someone leaves the team. Revoke one badge, and every shared account on Stellar refuses them.**

[Try it in your browser](https://square-4.github.io/lanyard/#try) · [For judges](#for-judges) · [How to run](#how-to-run)

![Dave pays from two accounts, two admins revoke his badge, and both accounts refuse him](docs/screenshots/leaving.gif)

Shared accounts keep a list of keys, and every account has its own. So one person leaving, or one lost phone, means editing each account that person is on. Miss one and the key can still spend.

On Stellar mainnet, [44 keys](#is-this-a-real-problem) that sit on three or more shared accounts can each pay from some of them with no second approval. Those accounts hold 1.66 million XLM and $183,000 in USDC, nearly all of it in eight accounts.

Lanyard gives each person one *badge*: a small contract that says who they are, which org vouches for them and which key they use today. Team accounts (Ops, Payroll, the org's admin account) list badges, never keys. These things then happen **once**, on the badge:

| Event | What you do | What happens on every account |
|---|---|---|
| Someone leaves | Two admins revoke the badge | Refused everywhere from that ledger on, including accounts nobody has touched |
| Lost phone | Two admins start a recovery. The badge pauses at once and moves to the new key after a notice period, unless the person objects | Lost key refused from the first moment, new key works after the notice |
| New phone | The person rotates their badge to the new key (old and new key both sign) | New key works, old key is refused |

When a payment needs approval, the account delegates the check to the badges attached to it, and each badge delegates to its person's current key. This uses Protocol 27's delegated auth for custom accounts ([CAP-71](https://github.com/stellar/stellar-protocol/blob/master/core/cap-0071.md)).

**Try it in your browser, no wallet needed: https://square-4.github.io/lanyard/#try**

It opens an org of your own on Testnet in under a minute. Then you pay bills, let someone go and lose a phone, and see what the network allows. The keys are made in the tab and forgotten when you close it.

**You can bring your phone, too.** Press *Show the code*, scan it, and Bob's badge moves to a passkey on your phone. Ask for a payment on the computer and approve it on the phone with your fingerprint or face. No app, no wallet, and no server in between.

## For judges

Two quick ways to check that it works:

- **In the browser, no install:** open [Try it yourself](https://square-4.github.io/lanyard/#try) and press **Do it** through the nine steps. You let Dave go in one step, and then two accounts refuse him. Every result links to its transaction or names the contract error.
- **On your machine:** `npm ci && npm run demo`. It makes a new org on Testnet, runs 22 steps in two to three minutes, and stops if any step ends differently than it should. Seven of them are meant to be refused.

Where to look for each part of the score:

| | |
|---|---|
| **Working product** | [All 22 steps with their transactions](#testnet-deployment), and [approving a payment from a phone](#on-a-phone) |
| **Innovation** | [How it works](#how-it-works): accounts list people's badges instead of keys, using CAP-71. [OpenZeppelin's smart account](#works-with-openzeppelins-smart-account) accepts a badge without any change to its code |
| **Market fit** | [What mainnet looks like today](#is-this-a-real-problem), and a [key check](https://square-4.github.io/lanyard/#check) that works on real accounts now |
| **Code quality** | [Which test covers which security claim](#security-model), and [what it doesn't do](#limits-honest-notes) |

## How to run

Needs Node.js 22.12 or newer (the Stellar JS SDK requires it). Nothing else: the demo uses the WASMs committed in `deployments/wasm` (and uploads them if Testnet doesn't have them), funds new keys from Friendbot and runs on Testnet.

```bash
git clone https://github.com/Square-4/lanyard && cd lanyard
npm ci
npm run demo
```

`npm run demo` deploys a fresh org (four badges, three accounts) and runs [these 22 steps](#testnet-deployment) with new keys. It prints each step's transaction link or refusal reason and exits non-zero if anything differs from what's expected. It takes two to three minutes, mostly waiting for ledgers. Your run is saved to `deployments/last-run.json`, and its keys to `.secrets/` (gitignored).

The same two commands passed from a clean checkout on [Linux](https://github.com/Square-4/lanyard/actions/runs/51644446642/job/159634828019), [Windows](https://github.com/Square-4/lanyard/actions/runs/51644446642/job/159634828381) and [macOS](https://github.com/Square-4/lanyard/actions/runs/51647834206/job/159646098198) (Intel) on 24 December 2026.

Then look at your org:

```bash
npm run status -- last     # badges and accounts, read from Testnet, in the terminal
npm run web                # the page, at http://localhost:5173/?run=last
```

`npm run status` and `npm run web` without `last` show the reference org.

More to run:

```bash
npm run check -- G…        # which shared accounts on mainnet still accept this key? (read only)
npm test                   # the SDK's unit tests, no network
npm run demo:openzeppelin  # a badge on OpenZeppelin's smart account, paying in USDC
npm run test:phone         # the phone flow in two separate browsers, on Testnet (needs Edge or Chrome)
```

`test:phone` opens the real page in one browser as the computer and in another as Bob's phone, with the browser's virtual authenticator in place of a finger. Bob joins, approves, refuses a takeover and pays on his own. Add a URL to test a deployed page: `node scripts/phone-test.mjs https://square-4.github.io/lanyard/`.

**Contracts.** These need Rust with the `wasm32v1-none` target and [stellar-cli](https://github.com/stellar/stellar-cli) 30.x. The first build compiles the Soroban host and takes a while.

```bash
stellar contract build
node scripts/copy-wasm.mjs      # the team-account tests load the badge WASM from deployments/wasm
cargo test --workspace
cargo clippy --workspace --all-targets -- -D warnings
```

CI ([`.github/workflows/ci.yml`](.github/workflows/ci.yml)) runs the following on every push:
- format check, contract build, tests and clippy
- the SDK, CLI and web typecheck, the SDK tests and the web build

## The problem

A team's money on Stellar usually sits in multisig accounts: classic accounts with several signers, or smart accounts with a signer list. Either way, **each account stores each person's key**. An org with five shared accounts and twelve people has dozens of (account, key) pairs, and every staff change has to be applied to all of them:

- A phone is lost, so its key is removed from every account it is on, each change needing that account's quorum. Missing one leaves a live key behind.
- Someone leaves. Same again, and the account they were the second signer on may now be unable to reach its quorum at all.
- Someone gets a new laptop. Same again, for no security reason at all.

### Is this a real problem?

Five signs that it is, checked on 23 to 25 December 2026:

- **On Stellar itself.** The Stellar Development Foundation publishes [12 accounts](https://stellar.org/foundation/mandate) that hold its XLM. The same three keys are signers on 11 of them, and each of the 11 keeps its own list. Changing one of those keys means editing 11 lists. On all of mainnet, [one of these keys](https://horizon.stellar.org/accounts?limit=200&signer=GBZ3ZDKQAU2WDQA36OAPTOPQRZTSKTNEI6BERUBZRWS4GCIZJPXRUSVQ) signs for more than 25 accounts. The ledger doesn't say if a key is a person or a device, and nothing here suggests their setup is unsafe. It's just what a shared key costs today, even for the people who know Stellar best.
- **Not only there.** stellar.expert's public directory lists 508 live accounts of exchanges, issuers, funds and apps, and 135 of them are shared. Of the 325 keys on those, 98 are on three or more shared accounts across mainnet, and 42 are on ten or more. Wallet services that co-sign for customers are left out. A key can be a person, a device or a server, and the ledger doesn't say which. Without the Foundation's own keys, 89 are on three or more, and 44 of those can pay alone from at least one shared account: 228 accounts in all, holding 1,662,667 XLM and 182,928 USDC on 25 December 2026. About 97% of that is in eight accounts. Count it again with `node scripts/shared-keys.mjs` (last result: [`docs/shared-keys.json`](docs/shared-keys.json)).
- **One person, three wallets.** In December 2025 TrueFi DAO needed [a proposal](https://snapshot.box/#/s:truefi-dao.eth/proposal/0xd26b5b97d84b472807a4f9bb948a44a1fa21ae74a361be46d8678e9b63f6c585) to replace one signer on its Treasury, Payroll and Plume wallets. (Those are Safe wallets, not Stellar.)
- **Missing one is enough.** In December 2023 attackers got into Ledger's Connect Kit through a former employee. Ledger had removed that person's access to its other systems, but [not to NPMJS](https://www.ledger.com/blog/security-incident-report). That was a software account, not a wallet, but it's the same mistake: many places to remove one person from, and one was missed.
- **It has its own checklist.** The Security Alliance has [a page on leaving a multisig](https://frameworks.securityalliance.org/multisig-for-protocols/offboarding). Its example deadlines run from 48 hours to 14 days, depending on the risk. With a badge, removal is one change, and every account refuses the person from that ledger on.

**Check it on your own accounts.** Paste a public key on the [Check a real key](https://square-4.github.io/lanyard/#check) tab, or run `npm run check -- G…`. It lists every shared account on Stellar's main network that still accepts that key, says where it can pay alone, and finds accounts where the others couldn't remove it without its own signature. It only reads, and it's useful even if you never use a badge.

This is the "offboarding checklist" problem that companies solved years ago for logins with single sign-on. Lanyard does the same for on-chain accounts: one identity per person, many accounts that refer to it.

## Who it's for

- **Small companies, DAOs and grant programs** that hold operating funds on Stellar in more than one account, with staff who come and go.
- **Anchors, payroll and treasury teams** who need "one person can pay routine bills, two people for anything bigger" with an audit trail of who approved what.
- **Wallet and smart-account builders**: a badge is a normal contract account, so anything that accepts a contract address as a signer can list it. [OpenZeppelin's smart account does](#works-with-openzeppelins-smart-account), unmodified.

## How it works

```
             approves with                   delegates to             delegates to
payment  ───────────────────►  Ops account  ──────────────►  Bob's badge  ──────────►  Bob's current key
                               (lists badges,                (org, key,                (a Stellar key or a
                                policy, limits)               revoked?)                 passkey)
```

**Badge** (`contracts/badge`, one per person)

- Stores `org`, `key`, `label`, `revoked`, `key_version`, a recovery delay and any recovery under way.
- `__check_auth` refuses if the badge is revoked or paused, and unless the key attached under it is exactly the current key. Then it delegates to that key.
- `rotate(new_key)` needs the badge itself (so its current key) and the new key.
- `start_recovery(new_key)` needs the `org` and the new key. The badge is paused from that ledger on.
- `finish_recovery()` can be called by anyone once the notice period is over. The badge moves to the new key.
- `cancel_recovery(ready_at)` needs the current key. It is the only thing a paused badge approves, and it names the recovery it refuses, so an unused signature can't stop a later one.
- `revoke()` needs the `org`. There is no un-revoke and no veto.
- Every change emits an event (`KeyChanged`, `RecoveryStarted`, `RecoveryCancelled`, `BadgeRevoked`).

**Team account** (`contracts/team-account`, one per pot of money)

- Stores `org`, the hash of the badge code it accepts, `members` (badge addresses, at most 16), `threshold`, `large_threshold` and a daily limit per token.
- `__check_auth` requires every attached badge to be a member, **no two of them forwarding to the same key** (a badge that forwards to another badge is refused, since that would hide whose key it is), and at least:
  - `threshold` badges for **everyday** calls: only `transfer` on a token that has a daily limit, while today's total (UTC day of the ledger time) stays within it;
  - `large_threshold` badges for **everything else**: over-limit payments, tokens without a limit, `approve` and every other call, calls on the account itself, and creating contracts.
- **A look-alike can't vote.** A contract could copy a badge's interface and approve anything. So each account is created with the hash of the real badge code and checks it at every approval, not only when a member is added. One case needs a check off chain, which the SDK does: see [Limits](#limits-honest-notes).
- Every approval emits an `Approved` event with the badges it was approved by, in the same transaction as the payment: the audit trail is on chain.
- A spend is recorded against today's limit whenever a payment fits in it, whoever approves. A payment that would go over the limit (so needs the large quorum) doesn't use it up.
- Members must be badges of the account's own org, so every member can be recovered and revoked by that org.
- Members, policy and limits are changed only by the `org`, normally the admin team account, which is itself a quorum of badges. So when a member is revoked, the admins can replace them.
- The constructor and `set_policy` refuse a setup in which the working badges (not revoked, different keys) can't reach the large quorum, and `remove_member` refuses to cause one.
- Badges and accounts top up their own storage TTL to about 30 days when they approve something, so one used at least every four weeks does not expire.

**Passkey** (`contracts/passkey`, one per device, optional)

- An account that is one P-256 passkey, so a badge can point at the fingerprint, face or PIN on someone's own device. A plain Stellar key works just as well.
- `__check_auth` checks the WebAuthn signature: that it is for exactly this approval, that the device verified its owner (not only that someone touched it), and that the key is the right one.
- Nothing in it can be changed. A new device is a new passkey, and the badge moves to it like to any other key.

**Approving from different devices.** A payment request is a CAP-71 auth entry: the payment, plus the approvals so far. What each person signs doesn't depend on who else has signed, so the request travels as a link, picks up one approval per device, and whoever completes the quorum sends it. The phone shows the payment it reads from the very bytes it signs. Whoever holds the link can approve it or send it, but can't change the payment. Everything is after the `#` of the link, which browsers don't send to the web server.

In the reference org, the admin account's address is computed before it is deployed. That way each badge can name it as its org, and the admin account names itself.

## Verify it in 5 minutes

1. Open [Try it yourself](https://square-4.github.io/lanyard/#try) and press **Do it** through the nine steps of the tour. Each result links to its transaction or names the contract error that refused it. Afterwards, press **Lost phone** on Carol, then **Carol refuses**.
2. Further down the same page, press **Show the code** and scan it with a phone (or press *Open it in a new tab*, which uses this computer's fingerprint reader or PIN). Take Bob's badge, then press **Ask Bob to approve a payment** and approve it on the phone. Press **Lost phone** on Bob, and the phone lets you refuse.
3. Look at the [reference org](https://square-4.github.io/lanyard/). People and accounts are read from Testnet when the page loads, and the history links to stellar.expert. In step 10, Bob's *new* phone pays from Ops, and Ops was never edited.
4. Run the same thing from the command line (`npm ci && npm run demo`, above). It deploys a fresh org and stops loudly if any step doesn't end exactly as expected, including the reason for each refusal.
5. Run the contract tests (`cargo test --workspace`).

![Team accounts and the lifecycle log of the reference org](docs/screenshots/accounts-and-history.jpg)

## On a phone

![A payment asked for on a computer and approved on a phone](docs/screenshots/phone.gif)

## Works with OpenZeppelin's smart account

`npm run demo:openzeppelin` gives a badge to an account that has never heard of Lanyard: [OpenZeppelin's smart account](https://github.com/OpenZeppelin/stellar-contracts) (`stellar-accounts` 0.8.0), compiled from the library with nothing added ([`examples/openzeppelin`](examples/openzeppelin/src/lib.rs)). It holds Circle's Testnet USDC, and the badge is its only signer. A run of 22 Dec 2026, account [`CBEINLYY…YAL26`](https://stellar.expert/explorer/testnet/contract/CBEINLYYTCQ3IEW6PUWAKITN46IL7XOMOSC5QHQPLEMGWFXPJUNYAL26):

| Step | Result |
|---|---|
| Erin pays 5 USDC, approving with her badge | [49618d42f7…](https://stellar.expert/explorer/testnet/tx/49618d42f711066960af43a7cabf9fa4427cde52f12602467d499bf6adeeea98) |
| She moves her badge to a new phone | [b8be3f2a0c…](https://stellar.expert/explorer/testnet/tx/b8be3f2a0cfdbad24e958fc3a2dc0865874eaf6af70514e18578ed6ac8bcbf6e) |
| Her old laptop tries to pay | refused: `WrongKey` |
| Her new phone pays 5 USDC | [1ded134869…](https://stellar.expert/explorer/testnet/tx/1ded134869cfbe9c9ecf004a18649bad032c87c5a1537f90233a36c42e51f0d2) |
| She leaves, and the org revokes her badge | [a1946b8624…](https://stellar.expert/explorer/testnet/tx/a1946b8624aa2b948544fec5a07cf2eeabb9b8d9cc90615e84b06a6455540ca0) |
| She tries to pay | refused: `Revoked` |

The OpenZeppelin account was deployed once and never edited.

## Security model

**48 contract tests passing** (41 in [`contracts/team-account/src/test.rs`](contracts/team-account/src/test.rs) and 7 in [`contracts/passkey/src/test.rs`](contracts/passkey/src/test.rs)). The team account's tests build real CAP-71 auth entries (account → badges → keys) and run them in the host's enforcing mode against the real badge WASM. Refusal tests check the exact contract error code, not just "it failed". Another 21 tests in [`sdk/test`](sdk/test) cover payment links, passkey signatures, who holds which phone, and the key check.

<details>
<summary>All 48 contract test claims and test names</summary>

| Claim | Test |
|---|---|
| One badge can pay within the daily limit | `one_badge_pays_within_the_daily_limit` |
| Over the limit needs the large quorum; over-limit payments don't use up the allowance | `over_the_daily_limit_needs_the_large_quorum` |
| The limit adds up across payments and resets the next UTC day | `daily_limit_adds_up_and_resets_the_next_day` |
| A token without a limit always needs the large quorum | `a_token_without_a_limit_always_needs_the_large_quorum` |
| Any other call (even `approve`) needs the large quorum | `any_other_token_call_is_large_even_approve` |
| A badge that isn't a member is refused (`NotAMember`) | `a_badge_that_is_not_a_member_is_refused` |
| An entry with no badges is refused (`NoSigners`) | `an_entry_with_no_badges_is_refused` |
| A badge used with someone else's key is refused (`WrongKey`) | `a_badge_with_someone_elses_key_is_refused` |
| Revoking one badge stops it on every account at once (`Revoked`) | `revoking_a_badge_stops_it_on_every_account_at_once` |
| Revoking needs the admin quorum | `revoking_needs_the_admin_quorum` |
| A revoked badge can't be rotated, recovered or revoked again | `a_revoked_badge_cannot_be_rotated_recovered_or_revoked_again` |
| Rotating once moves the key on every account; the old key is refused | `rotating_a_key_once_moves_it_on_every_account` |
| Rotation needs both the current and the new key | `rotate_needs_the_current_key_and_the_new_key` |
| A lost key is recovered by the admin quorum, without the old key | `a_lost_key_is_recovered_by_the_admin_quorum` |
| The key changes only after the notice period (`TooEarly`) | `a_recovery_waits_out_the_notice_period` |
| The badge approves nothing while a recovery runs, and recoveries can't be stacked (`RecoveryPending`) | `a_badge_is_paused_while_its_recovery_runs` |
| The person can veto a takeover, and is back at work at once | `the_person_can_refuse_a_takeover` |
| Only the current key can veto (`WrongKey`) | `only_the_current_key_can_refuse_a_recovery` |
| A veto only works on the recovery it names (`NoRecovery`) | `a_refusal_only_works_on_the_recovery_it_names` |
| A paused badge won't approve a veto bundled with anything else | `a_paused_badge_approves_a_refusal_and_nothing_with_it` |
| Whoever holds a stolen key can veto a recovery, but not a revoke | `a_stolen_key_can_refuse_a_recovery_but_not_a_revoke` |
| A recovery needs the new key's signature too | `a_recovery_needs_the_new_keys_signature` |
| Starting and refusing a recovery emit events, so people can be alerted | `recoveries_are_announced_so_the_person_can_object` |
| Revoking drops a recovery under way | `revoking_drops_a_recovery_under_way` |
| The notice period is at most 30 days (`BadDelay`) | `a_badge_refuses_a_notice_period_over_30_days` |
| Only the org changes who is on an account | `only_the_org_changes_who_is_on_an_account` |
| After a revoke, the org replaces the member and the account works again | `after_a_revoke_the_org_replaces_the_member_and_the_account_works_again` |
| Removing a member can't drop an account below its own quorum (`BadThresholds`) | `an_account_can_never_lock_itself_out` |
| Revoked badges don't count toward that check; replacing first, then removing, works | `revoked_badges_do_not_count_toward_the_lock_out_check` |
| Only the org sets limits and policy; negative limits are refused (`BadLimit`) | `the_org_sets_daily_limits_and_policy` |
| Two badges with the same key are one person, not two (`DuplicateKey`) | `two_badges_with_one_key_count_as_one_person` |
| Rotating a badge onto a colleague's key doesn't double their vote (`DuplicateKey`) | `moving_a_badge_onto_a_colleagues_key_does_not_double_their_vote` |
| A badge that forwards to another badge can't be listed and can't vote (`KeyIsABadge`) | `a_badge_behind_another_badge_has_no_vote` |
| An account can't approve for itself through a badge that points back at it | `an_account_cannot_vouch_for_itself` |
| Members must be badges of this org (`WrongOrg`); a bare key isn't accepted (`NotABadge`) | `members_must_be_badges_of_this_org` |
| A contract posing as a badge can't be added, can't vote, and can be removed (`NotABadge`) | `a_contract_posing_as_a_badge_is_never_a_member` |
| A badge that stops answering can't block the org from changing the account | `a_broken_badge_cannot_block_the_org` |
| Every approval records who approved it | `every_approval_leaves_a_record_of_who_approved` |
| Accounts and badges in use don't expire | `using_an_account_keeps_it_and_its_badges_from_expiring` |
| An admin can't approve a change to their own badge; the others can | `an_admin_cannot_approve_changes_to_their_own_badge` |
| The constructor rejects unusable policies, duplicates, negative limits and foreign badges | `constructor_rejects_unusable_policies` |
| A passkey approves exactly what it signed, and nothing else (`WrongChallenge`) | `a_passkey_approves_what_it_signed`, `a_signature_for_one_approval_does_not_work_for_another` |
| A passkey counts only if the device checked its owner (`NotVerified`) | `the_device_must_have_checked_its_owner` |
| Another passkey's signature, or a tampered one, is refused | `another_passkey_or_a_changed_document_is_refused` |
| Making a passkey can't pass for an approval | `registering_a_passkey_is_not_an_approval` |
| A passkey account never changes its key; the challenge encoding matches the standard | `it_only_ever_has_the_key_it_was_made_with`, `the_challenge_is_plain_base64url` |

</details>

Why attached badges can't be faked: the list of delegates in a CAP-71 entry isn't signed. Each badge and each key, though, checks the same payload, so a submitter can leave delegates *out* but can't add one that didn't approve. Leaving one out either makes the check fail or, if more people signed than were needed, drops the extra name from the `Approved` event.

## Testnet deployment

Reference run of 22 Dec 2026 (`npm run demo -- --publish`). Everything is in [`deployments/testnet.json`](deployments/testnet.json). Storage TTLs were extended to about 60 days with `scripts/extend.cjs`.

**Contract code** (the same bytes as [`deployments/wasm/`](deployments/wasm); `stellar contract build` reproduces them)

| WASM | sha256 / hash on chain |
|---|---|
| badge | `5fa4bf31d1a4724b2cde6f967f22b184c3885f8cdaeeacb20c72a716e7ee2839` |
| passkey | `d91c95b8d2b62b329e168a795744fa93320fed3210b7b39faaa93ed80a9d7dd4` |
| team account | `e014549677623329bff5a01664a37983088508d05196275112d946089c19e806` |

**Contracts**

| Contract | ID |
|---|---|
| Badge: Alice (finance) | [`CAUVFZK2L7SQK5BKTCUYXJZ7VLOIFO3UBDJIE73T3K5GBS7MM3A3ZDGT`](https://stellar.expert/explorer/testnet/contract/CAUVFZK2L7SQK5BKTCUYXJZ7VLOIFO3UBDJIE73T3K5GBS7MM3A3ZDGT) |
| Badge: Bob (engineering) | [`CA4XQ2KOTCNDDV44JIVZE3EYI6LELHSEUY2DTF5MZBBMKCHDABVBQAMQ`](https://stellar.expert/explorer/testnet/contract/CA4XQ2KOTCNDDV44JIVZE3EYI6LELHSEUY2DTF5MZBBMKCHDABVBQAMQ) |
| Badge: Carol (CEO) | [`CDK5NUU5HZI2WRWNTOIZLPAG77AJHJXL6MDVHM2MWFJDTIE2ITQB6II5`](https://stellar.expert/explorer/testnet/contract/CDK5NUU5HZI2WRWNTOIZLPAG77AJHJXL6MDVHM2MWFJDTIE2ITQB6II5) |
| Badge: Dave (ops) | [`CA5MFFSCEAQ75UXCAF2RSCRCH334B6VCKYWMYNQJBKX3YDTLKTFAF2OV`](https://stellar.expert/explorer/testnet/contract/CA5MFFSCEAQ75UXCAF2RSCRCH334B6VCKYWMYNQJBKX3YDTLKTFAF2OV) |
| Admin account (org root, 2 of 3) | [`CAWSFDNZW4W6AI6IEGD2GYJKJ2H72RZ6EG3RJI5XL4RZQOUA7TRALCIP`](https://stellar.expert/explorer/testnet/contract/CAWSFDNZW4W6AI6IEGD2GYJKJ2H72RZ6EG3RJI5XL4RZQOUA7TRALCIP) |
| Ops account (1 up to 100 XLM/day, else 2) | [`CC6EXASK7LUP5DF6N6OLPOLHBUUZ4NE5OJNYQ23ZBZBTBJTIWG7ZHTZJ`](https://stellar.expert/explorer/testnet/contract/CC6EXASK7LUP5DF6N6OLPOLHBUUZ4NE5OJNYQ23ZBZBTBJTIWG7ZHTZJ) |
| Payroll account (1 up to 100 XLM/day, else 2) | [`CDEOORM6IOMXIOUQDHZNEIPJQAV45HXNV23VYRSCF2WLIZ527OW7O6K3`](https://stellar.expert/explorer/testnet/contract/CDEOORM6IOMXIOUQDHZNEIPJQAV45HXNV23VYRSCF2WLIZ527OW7O6K3) |

**Lifecycle.** Fifteen transactions, plus seven refusals. A refusal means the Testnet RPC ran the account's and badges' checks and returned that contract error, so no transaction was sent.

<details>
<summary>All 22 steps, with transactions</summary>

| # | Step | Approved by | Result |
|---|---|---|---|
| 1 | Dave pays a 25 XLM bill from Ops on his own | Dave | [5468cca9db…](https://stellar.expert/explorer/testnet/tx/5468cca9db75044db6c5dde974682e725b282a4f0eb0c6abc6a6e60ffd75cceb) |
| 2 | Dave tries to pay 150 XLM on his own, over the 100 XLM daily limit | Dave | refused: `NotEnoughSigners` |
| 3 | Dave pays 20 XLM from Payroll with the same badge | Dave | [b0aeded6e1…](https://stellar.expert/explorer/testnet/tx/b0aeded6e1a778164cca882a1f9bd63a4763f4f6bdd2441a38967137222c527c) |
| 4 | Two admins start moving Bob's badge to a new phone | Alice + Carol | [b308c75cff…](https://stellar.expert/explorer/testnet/tx/b308c75cffc7f4a9ccbcaad9d9c4ab888541ed66a96e57c6fe6b9a65ed82f200) |
| 5 | Whoever has Bob's lost phone tries to pay from Ops | Bob's lost phone | refused: `RecoveryPending` |
| 6 | Someone tries to finish the recovery before the notice is over | anyone | refused: `TooEarly` |
| 7 | Meanwhile Alice gets a new phone and moves her own badge to it | Alice | [0e2546a672…](https://stellar.expert/explorer/testnet/tx/0e2546a6720505dc192f64c7a96f72c2129ffe713378612f9e0be4e0b65bd99d) |
| 8 | The notice is over: Bob's badge moves to his new phone | anyone | [158c32f618…](https://stellar.expert/explorer/testnet/tx/158c32f618e49688f230ff21a7ac55edb9cbab516d00de4f51e30c7144c5b531) |
| 9 | Bob's lost phone tries again | Bob's lost phone | refused: `WrongKey` |
| 10 | Bob's new phone pays 10 XLM from Ops, which nobody edited | Bob | [6108f94e75…](https://stellar.expert/explorer/testnet/tx/6108f94e7514517bf812b7b38e031973eae4a7fd6d53ce82f210ad72aa6e0e3b) |
| 11 | Bob and Dave approve the 150 XLM payment together | Bob + Dave | [735535d804…](https://stellar.expert/explorer/testnet/tx/735535d8045728c5679ee675670a119589a971bad3922e5bbf26aa1c07834987) |
| 12 | Bob moves his badge from a Stellar key to a passkey | Bob | [2b177f4fe1…](https://stellar.expert/explorer/testnet/tx/2b177f4fe1c9f7666e5a894ef5a7ccde10f5bfcdc0999a341bbeca6975855fa7) |
| 13 | Dave asks for 120 XLM from Ops and tries to send it before Bob approves | Dave | refused: `NotEnoughSigners` |
| 14 | Bob gets the request as a link, adds his approval and sends it | Dave + Bob | [7af0eab59e…](https://stellar.expert/explorer/testnet/tx/7af0eab59e91a9a7ea937e4634c880bf728986add9fae8d8c461ff5bd68bc89c) |
| 15 | Alice and Bob start moving Carol's badge without asking her | Alice + Bob | [e58aec6f65…](https://stellar.expert/explorer/testnet/tx/e58aec6f651f9b4c023054897159ff984d57ef874f3308c484bfbda01bfe513c) |
| 16 | Carol sees the notice and refuses, with the phone she still has | Carol | [c1d4476899…](https://stellar.expert/explorer/testnet/tx/c1d447689907fe386d8eb8c801591ae1decc6a58514bbf739809f33aea631a51) |
| 17 | Two admins revoke Dave's badge, once | Alice + Carol | [5bf50e44f0…](https://stellar.expert/explorer/testnet/tx/5bf50e44f0de2ae1f3dbf26b2b9e7cd5cc48f1516b9010d235d4f5920e29d6a5) |
| 18 | Dave tries to pay from Ops | Dave | refused: `Revoked` |
| 19 | Dave tries to pay from Payroll | Dave | refused: `Revoked` |
| 20 | The admins put Carol on Payroll in his place | Alice + Bob | [affdf5354f…](https://stellar.expert/explorer/testnet/tx/affdf5354f5392de9a4e1108d16821da620885b7fd6500ace0fb73acf9828189) |
| 21 | The admins take Dave off Payroll | Alice + Bob | [95b0c1fbfa…](https://stellar.expert/explorer/testnet/tx/95b0c1fbfa04923299ef067da9e200db7e77a3c44510a00c324cf7858214fbf0) |
| 22 | Alice and Carol pay a 150 XLM invoice from Payroll | Alice + Carol | [7518fc4280…](https://stellar.expert/explorer/testnet/tx/7518fc42801d8aa87a6d92db77e39329dc1510075f4f7ec10b5137e2c0ddb923) |

</details>

From step 9 on, "Alice" and "Bob" are the new phones from steps 7 and 8, and from step 12 on Bob's is a passkey. No account was edited for any of these changes. In this run the passkey is a key of the same kind held by the script, since a command line has no fingerprint reader; on the live page it is a real one. The notice period is 30 seconds in this run, so the demo can wait for it; a real org would use a day or more.

<details>
<summary>Setup transactions</summary>

| Step | Transaction |
|---|---|
| Create people and vendor accounts | [d259b5caca…](https://stellar.expert/explorer/testnet/tx/d259b5cacae47e319425bb1cfd5a957272d90163856b2d0f22e96a9057d392fb) |
| Upload team account WASM | [71aac5120f…](https://stellar.expert/explorer/testnet/tx/71aac5120f757a314faa823018a157ce0a8c61e5b6221ff66ee907cf660d53dd) |
| Deploy Alice's badge | [e77bab5fb6…](https://stellar.expert/explorer/testnet/tx/e77bab5fb6e7fa8096b56e61249357eb9e48cc890a8925b41fc51455632ec768) |
| Deploy Bob's badge | [a648c418ce…](https://stellar.expert/explorer/testnet/tx/a648c418ce1789d7715fea3b22b134d7fab145be68786a6bb44c6edff4426905) |
| Deploy Dave's badge | [b30835fa48…](https://stellar.expert/explorer/testnet/tx/b30835fa48fd3ad3d6a02d4f681313f5b1ca3fd96b7a92eccd470ab768700c98) |
| Deploy Carol's badge | [e6825b6a87…](https://stellar.expert/explorer/testnet/tx/e6825b6a875df7a1758d97d862700b1e485b458b5711c541a1c4859f5fb6105c) |
| Deploy payroll account | [f7057a1fe0…](https://stellar.expert/explorer/testnet/tx/f7057a1fe0fb9a4815e7494b2f2bd357bbba10451b05339a7bb1522c88e6b5e8) |
| Deploy admin account | [5546a55552…](https://stellar.expert/explorer/testnet/tx/5546a55552e6cf8ab3fb6b404e2d07ec491001a21cadf3b0bb156f0a1396f063) |
| Deploy ops account | [8150983a26…](https://stellar.expert/explorer/testnet/tx/8150983a2658340711d8ff0892197eca0bc57e121aab6bc2e04898aa22f3000a) |
| Fund ops (600 XLM) | [51c1572b21…](https://stellar.expert/explorer/testnet/tx/51c1572b214abfa16f4f98ff240d0cca4d5e6842a88cd6a4f37e75a3ef175e73) |
| Fund payroll (400 XLM) | [a29b2e3ecc…](https://stellar.expert/explorer/testnet/tx/a29b2e3ecc25fabaef33de81ea5022f4cd16673ef3121105b8f7214f117d87c1) |
| Extend TTLs to ~60 days | [3eabc140f9…](https://stellar.expert/explorer/testnet/tx/3eabc140f9866283ee050c055e61783f012d1ff427c74cd3c1b8ef4cd354300e) |

</details>

**TTL upkeep.** `node scripts/keys.cjs` shows how long each ledger entry of the reference deployment lives. `node scripts/extend.cjs` extends them, which needs the reference run's keys in `.secrets/`.

## Layout

```
contracts/badge          one per person: key, org, recovery, revoke; __check_auth delegates to the key
contracts/passkey        optional: a device's passkey as the key behind a badge
contracts/team-account   holds funds: member badges, two quorums, daily limits; tests in src/test.rs
sdk/src/stellar.ts       building and signing nested CAP-71 auth entries, simulate → sign → re-simulate → send
sdk/src/org.ts           create an org and use it: pay, rotate, recover, refuse, revoke, change members
sdk/src/request.ts       payment requests that travel between devices and collect approvals
sdk/src/passkey.ts       passkeys as Stellar keys
sdk/src/check.ts         which mainnet accounts a key still signs for
sdk/test                 unit tests for requests, signatures and the key check
sdk/src/state.ts         read a whole org from the ledger in one RPC call
cli/                     `npm run demo` (the 22 steps), `demo:openzeppelin`, `status` and `check`, on top of the SDK
web/                     the page (React + Vite, on GitHub Pages), on top of the same SDK; Phone.tsx is the phone's side
examples/openzeppelin    OpenZeppelin's smart account, unmodified, for the demo above
deployments/             testnet.json (reference run) and the deployed WASMs
scripts/                 the two-browser test, the shared-key count, copy-wasm, TTL keys and extend
```

## Limits (honest notes)

- Testnet only and **unaudited**. Don't hold real funds with it.
- **The org's admins are still the root of trust.** The notice period lets a person veto a quiet takeover of their badge. But two admins can always revoke a badge, issue a new one and list that instead. That is visible on chain, and it is what makes offboarding work.
- **Lost key: recover. Stolen key: revoke.** The veto belongs to whoever holds the current key, and the contract can't tell a thief from the owner. A thief who acts can cancel the recovery and end the pause. A revoke can't be cancelled.
- **Someone has to notice.** The veto only helps if the person hears about the recovery. The badge emits `RecoveryStarted` for that, but this repo has no notifier. A notice period of 0 is allowed and means no veto.
- **Don't list a badge that borrows its code.** Since CAP-85 a contract can run code through a reference that someone else controls. Such a badge shows the right code hash, but the reference's owner could swap the code for a moment, undo a revoke, and swap it back. Contracts can't tell the difference; the ledger entry can. The SDK refuses to add such a badge, and `npm run status` and the page flag it. A badge deployed the normal way can never change its code.
- **The org can still lose its quorum, like any multisig.** Revoking happens on the badge, which doesn't know which accounts list it. If the admins revoke one of three admins and then a second loses their phone, no quorum is left to recover anyone. Add a replacement admin *before* revoking one. An admin also can't vote on a change to their own badge (the host won't re-enter a running contract), so the other admins must approve it.
- **"One person" means one key.** Two badges with the same key count once, but one person holding two badges with two different keys counts twice. So does someone whose colleague hands them a key, or points a badge at a contract of their own that asks the same key. The org decides who gets a badge, just as it decides who gets a login.
- **It is a demo org, not a product.** On the page only Bob can move to a real phone; one tab plays the other three. Requests travel as links that people send each other: there are no notifications and no inbox.
- **An invitation is a secret until it is used.** The link that hands over a badge carries the badge's temporary key, so whoever opens it first becomes Bob. Taking the badge replaces that key, and the link stops working. Send it like you would send a password reset.
- **Moving over takes work.** Existing multisig accounts can't list a badge: a classic account can't have a contract as a signer. A team has to open a Lanyard account and move its funds there.

<details>
<summary>Smaller ones</summary>

- **Check a badge before adding it.** Anyone can deploy a genuine badge that names your org, with a key of their own. It has no power until two admins list it, so they should compare its key first (`info`).
- **The badge code is fixed per account.** There is no upgrade path: a new badge version means new accounts.
- **Shared code needs rent.** Badges and accounts keep their own entries alive, but not the contract code they all share, because one payer would then be charged for everyone (26 XLM for 30 days on Testnet). Anyone can extend it (`scripts/extend.cjs`). If it does lapse, nothing is lost: the next transaction has to restore it, and pays for that.
- **Daily limits are per UTC calendar day** of the ledger time, not a rolling 24 hours. Someone with one badge can spend up to twice the limit across midnight.
- **Only `transfer` counts as everyday spending**, and only on tokens the org gave a limit. Everything else (`approve`, allowances, any other call) needs the large quorum. A `transfer` made inside another contract's call, such as a swap, counts against the limit like any other.
- **A revoked badge stays listed** on accounts until the org removes it, though it's refused everywhere at once. Add the replacement first, then remove the revoked badge.
- **The passkey contract doesn't check which website asked.** Browsers only let a site use passkeys made for it, and that is what this relies on. It also ignores the signature counter, as synced passkeys always report 0.
- **Passkeys belong to the site's address.** If the page moved to another domain, people would need new passkeys, so new keys on their badges. On GitHub Pages, every project of the same account shares that address; a real deployment should have its own.
- **The phone's browser remembers which passkey goes with the badge.** If that is cleared (Safari may do so after a week without a visit), the badge needs a recovery.
- The phone keeps a throwaway Testnet account in the browser's storage to pay network fees. It has no say over the badge.
- **In the unit tests, a stand-in contract plays each person's key**: it always approves, so the tests check Lanyard's own rules, not signatures. The Testnet runs use real ed25519 and passkey signatures through the whole account → badge → key chain.
- At most 16 members per account. Amounts are in the token's smallest unit, and the demo uses XLM through its Stellar Asset Contract.

</details>

## License

MIT, see [LICENSE](LICENSE).
