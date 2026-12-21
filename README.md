# Lanyard

**Team accounts on Stellar that trust people, not keys.**

Each person gets one *badge*: a small contract that says who they are, which org vouches for them and which key they use today. Team accounts (Ops, Payroll, the org's admin account) list badges, never keys. When a payment needs approval, the account delegates the check to the badges attached to it, and each badge delegates to its person's current key. This uses Protocol 27's delegated auth for custom accounts ([CAP-71](https://github.com/stellar/stellar-protocol/blob/master/core/cap-0071.md)).

So the three things that normally mean editing every account a person is on happen **once**, on the badge:

| Event | What you do | What happens on every account |
|---|---|---|
| New phone | The person rotates their badge to the new key (old and new key both sign) | New key works, old key is refused |
| Lost phone | Two admins recover the badge to a new key | Same, without the lost key |
| Someone leaves | Two admins revoke the badge | Refused everywhere from that ledger on, including accounts nobody has touched |

Live, read-only view of the reference org: **https://square-4.github.io/lanyard/**

![People and their badges, read live from Testnet](docs/screenshots/people.jpg)

## The problem

A team's money on Stellar usually sits in multisig accounts: classic accounts with several signers, or smart accounts with a signer list. Either way, **each account stores each person's key**. An org with five shared accounts and twelve people has dozens of (account, key) pairs, and every staff change has to be applied to all of them:

- A phone is lost, so its key is removed from every account it is on, each change needing that account's quorum. Missing one leaves a live key behind.
- Someone leaves. Same again, and the account they were the second signer on may now be unable to reach its quorum at all.
- Someone gets a new laptop. Same again, for no security reason at all.

This is the "offboarding checklist" problem that companies solved years ago for logins with single sign-on. Lanyard does the same for on-chain accounts: one identity per person, many accounts that refer to it.

## Who it's for

- **Small companies, DAOs and grant programs** that hold operating funds on Stellar in more than one account, with staff who come and go.
- **Anchors, payroll and treasury teams** who need "one person can pay routine bills, two people for anything bigger" with an audit trail of who approved what.
- **Wallet and smart-account builders**: a badge is a normal contract account, so any team account, or anything else that accepts a contract address as a signer, can list it.

## How it works

```
             approves with                   delegates to             delegates to
payment  ───────────────────►  Ops account  ──────────────►  Bob's badge  ──────────►  Bob's current key
                               (lists badges,                (org, key,                (a G account or any
                                policy, limits)               revoked?)                 contract account)
```

**Badge** (`contracts/badge`, one per person)

- Stores `org`, `key`, `label`, `revoked` and `key_version`.
- `__check_auth` refuses if the badge is revoked. It also refuses unless the key attached under it is exactly the current key. Then it delegates to that key.
- `rotate(new_key)` needs the badge itself (so its current key) and the new key.
- `recover(new_key)` needs the `org` and the new key.
- `revoke()` needs the `org`. There is no un-revoke.
- Every change emits an event (`KeyChanged`, `BadgeRevoked`).

**Team account** (`contracts/team-account`, one per pot of money)

- Stores `org`, `members` (badge addresses, at most 16), `threshold`, `large_threshold` and a daily limit per token.
- `__check_auth` requires every attached badge to be a member, **no two of them forwarding to the same key** (a quorum counts people, not badges), and at least:
  - `threshold` badges for **everyday** calls: only `transfer` on a token that has a daily limit, while today's total (UTC day of the ledger time) stays within it;
  - `large_threshold` badges for **everything else**: over-limit payments, tokens without a limit, `approve` and every other call, calls on the account itself, and creating contracts.
- A spend is recorded against today's limit whenever a payment fits in it, whoever approves. A payment that would go over the limit (so needs the large quorum) doesn't use it up.
- Members must be badges of the account's own org (checked when the account is created and in `add_member`), so every member can be recovered and revoked by that org.
- Members, policy and limits are changed only by the `org`, normally the admin team account, which is itself a quorum of badges. So when a member is revoked, the admins can replace them.
- `remove_member` and `set_policy` refuse any change that would leave fewer working (non-revoked) badges than the large quorum needs.
- Badges and accounts extend their own storage TTL whenever they approve something, so one in daily use does not expire.

In the reference org, the admin account's address is computed before it is deployed. That way each badge can name it as its org, and the admin account names itself.

## Security model

Each claim is backed by one of the 24 tests in [`contracts/team-account/src/test.rs`](contracts/team-account/src/test.rs). The tests build real CAP-71 auth entries (account → badges → keys) and run them in the host's enforcing mode against the real badge WASM. Refusal tests check the exact contract error code, not just "it failed".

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
| Only the org changes who is on an account | `only_the_org_changes_who_is_on_an_account` |
| After a revoke, the org replaces the member and the account works again | `after_a_revoke_the_org_replaces_the_member_and_the_account_works_again` |
| Removing a member can't drop an account below its own quorum (`BadThresholds`) | `an_account_can_never_lock_itself_out` |
| Revoked badges don't count toward that check; replacing first, then removing, works | `revoked_badges_do_not_count_toward_the_lock_out_check` |
| Only the org sets limits and policy; negative limits are refused (`BadLimit`) | `the_org_sets_daily_limits_and_policy` |
| Two badges with the same key are one person, not two (`DuplicateKey`) | `two_badges_with_one_key_count_as_one_person` |
| Rotating a badge onto a colleague's key doesn't double their vote (`DuplicateKey`) | `moving_a_badge_onto_a_colleagues_key_does_not_double_their_vote` |
| Members must be badges of this org (`WrongOrg`); a bare key isn't accepted | `members_must_be_badges_of_this_org` |
| An admin can't approve a change to their own badge; the others can | `an_admin_cannot_approve_changes_to_their_own_badge` |
| The constructor rejects unusable policies, duplicates, negative limits and foreign badges | `constructor_rejects_unusable_policies` |

Why attached badges can't be faked: the list of delegates in a CAP-71 entry isn't signed. Each badge and each key, though, checks the same payload, so a submitter can leave delegates *out* (which only makes the check fail) but can't add one that didn't approve.

## Verify it in 5 minutes

1. Open the [live page](https://square-4.github.io/lanyard/). Every number on it is read from Testnet when it loads: badges, current keys, balances, quorums, today's spend.
2. Click any transaction in "What happened, in order" and check it on stellar.expert. In step 6, for example, Bob's *new* key pays from Ops, and Ops was never edited.
3. Run the whole thing yourself on Testnet (`npm ci && npm run demo`, below). It deploys a fresh org and stops loudly if any step doesn't go exactly as expected, including the reason for each refusal.
4. Run the contract tests (`cargo test --workspace`).

![Team accounts and the lifecycle log](docs/screenshots/accounts-and-history.jpg)

## Testnet deployment

Reference run of 21 Dec 2026 (`npm run demo -- --publish`). Everything is in [`deployments/testnet.json`](deployments/testnet.json). Storage TTLs were extended to about 60 days with `scripts/extend.cjs`.

**Contract code** (the same bytes as [`deployments/wasm/`](deployments/wasm); `stellar contract build` reproduces them)

| WASM | sha256 / hash on chain |
|---|---|
| badge | `dd1b17b0f3f6b4b25e2a4f2d72e1d6856d7f65fc39e58d55e9c25c92a41cca0c` |
| team account | `6dc571a018f27aac543bab0c0e850705ce5daf5f4aeafd036c03968f77b18325` |

**Contracts**

| Contract | ID |
|---|---|
| Badge: Alice (finance) | [`CDUVRBLEQMH25D353ITTXIBTP7AMG6GQXIPQYNXHNIURC323PYRRLO5F`](https://stellar.expert/explorer/testnet/contract/CDUVRBLEQMH25D353ITTXIBTP7AMG6GQXIPQYNXHNIURC323PYRRLO5F) |
| Badge: Bob (engineering) | [`CBE6NPF3NFFHT2FPDB4SDMZUKKRWYQJISID5NK7C66O6KJXY6DAK25XP`](https://stellar.expert/explorer/testnet/contract/CBE6NPF3NFFHT2FPDB4SDMZUKKRWYQJISID5NK7C66O6KJXY6DAK25XP) |
| Badge: Carol (CEO) | [`CAAXRC5C6MLCPG2FARTJKMMK5DM37W7F77Q4J6RD77CI7IZNVUJFUUV6`](https://stellar.expert/explorer/testnet/contract/CAAXRC5C6MLCPG2FARTJKMMK5DM37W7F77Q4J6RD77CI7IZNVUJFUUV6) |
| Badge: Dave (ops) | [`CCML3ZNPMTHKENEQQ227T77WPFKLNJHL4AJTWMQAQFX74RV6XLQBUFGD`](https://stellar.expert/explorer/testnet/contract/CCML3ZNPMTHKENEQQ227T77WPFKLNJHL4AJTWMQAQFX74RV6XLQBUFGD) |
| Admin account (org root, 2 of 3) | [`CDU2MD7FCDE7OVVJ3HA7WKOOC3FMUSW2MRPWYPAJIVEF46UMTY3ZNQZI`](https://stellar.expert/explorer/testnet/contract/CDU2MD7FCDE7OVVJ3HA7WKOOC3FMUSW2MRPWYPAJIVEF46UMTY3ZNQZI) |
| Ops account (1 up to 100 XLM/day, else 2) | [`CCU5FUHZ6GDB65L4BRVNZWLTRNZET6M4ZZFPRAXEAXBLTIVX4NDW23UT`](https://stellar.expert/explorer/testnet/contract/CCU5FUHZ6GDB65L4BRVNZWLTRNZET6M4ZZFPRAXEAXBLTIVX4NDW23UT) |
| Payroll account (1 up to 100 XLM/day, else 2) | [`CDH2CPKOQLQKXNRF6H2FRN4KZBSD5YMSDB627RLTGN5GBCT4Y3PA32UY`](https://stellar.expert/explorer/testnet/contract/CDH2CPKOQLQKXNRF6H2FRN4KZBSD5YMSDB627RLTGN5GBCT4Y3PA32UY) |

**Lifecycle.** Ten transactions, plus four refusals. A refusal means the Testnet RPC ran the account's and badges' checks and returned that contract error, so no transaction was sent.

| # | Step | Approved by | Result |
|---|---|---|---|
| 1 | Dave pays a 25 XLM bill from Ops on his own | Dave | [6c3ecc2313…](https://stellar.expert/explorer/testnet/tx/6c3ecc23135275f6c241f56c48fc6b1c276df3043356342c0e7f0abdca66a911) |
| 2 | Dave tries 150 XLM from Ops on his own (over the 100 XLM daily limit) | Dave | refused: `NotEnoughSigners` |
| 3 | Dave pays 20 XLM from Payroll with the same badge | Dave | [7d8c67a754…](https://stellar.expert/explorer/testnet/tx/7d8c67a75445f466ca1b12a519e2674156280d4b0968586a0bd6f440b7297f26) |
| 4 | Bob loses his phone: Alice and Carol move Bob's badge to his new key | Alice + Carol | [38ac9ce2e0…](https://stellar.expert/explorer/testnet/tx/38ac9ce2e0428d87c021cc6494be410ec198bf70ba2c3706053ab5efdd21c04b) |
| 5 | Bob's old key tries to pay from Ops | Bob (old key) | refused: `WrongKey` |
| 6 | Bob's new key pays 10 XLM from Ops, no change to Ops needed | Bob (new key) | [10cd10122f…](https://stellar.expert/explorer/testnet/tx/10cd10122fcb819d182ae8b6895630798d670ed0b026e501fe489c0837b15c78) |
| 7 | Bob (new key) and Dave approve the 150 XLM payment from Ops together | Bob + Dave | [5850ca50fc…](https://stellar.expert/explorer/testnet/tx/5850ca50fc6165cfa91f0518a53e34eb8658ff3973eb4f6404778d72afd9b751) |
| 8 | Alice gets a new phone and rotates her own key | Alice | [2bc0815557…](https://stellar.expert/explorer/testnet/tx/2bc0815557e161a2960c43f713ee7bf438e0694506a578ac83d7ce10b06b041c) |
| 9 | Dave leaves: Alice and Carol revoke Dave's badge in one transaction | Alice + Carol | [966ac28c9c…](https://stellar.expert/explorer/testnet/tx/966ac28c9c28e11358aade8f0ad6b395adbcca9e9d49615ca57113924288edd8) |
| 10 | Dave's key tries to pay from Ops | Dave | refused: `Revoked` |
| 11 | Dave's key tries to pay from Payroll | Dave | refused: `Revoked` |
| 12 | Admins put Carol on Payroll in place of Dave | Alice + Bob | [4f55c185ed…](https://stellar.expert/explorer/testnet/tx/4f55c185ed1736ff7545984e1c26f9a643786884619a37d317c47616a75b637e) |
| 13 | Admins take Dave off Payroll | Alice + Bob | [5c88a782a7…](https://stellar.expert/explorer/testnet/tx/5c88a782a7b7e6bf0ecbce23e524d564fe99daca384db47daadcae4dc397e23b) |
| 14 | Alice and Carol pay a 150 XLM invoice from Payroll | Alice + Carol | [653ff2b11b…](https://stellar.expert/explorer/testnet/tx/653ff2b11bd3f31b6d7106957107d0a395271a7e2976279ba98907d7c91543bb) |

In steps 12 and 13, "Alice" is Alice's new key from step 8, and "Bob" is Bob's recovered key from step 4. No account was edited for either change.

<details>
<summary>Setup transactions</summary>

| Step | Transaction |
|---|---|
| Create people and vendor accounts | [ebf21c621a…](https://stellar.expert/explorer/testnet/tx/ebf21c621ac219aed2a932c4c15ef60c9ba12e4f0aed30f8386b51e05848ef2e) |
| Upload badge WASM | [17f1ed7067…](https://stellar.expert/explorer/testnet/tx/17f1ed7067e7bafb7bbf55ce8e6c4d9a2b7ee35efb781a187274e321846fcf6b) |
| Upload team account WASM | [ab2f2fed49…](https://stellar.expert/explorer/testnet/tx/ab2f2fed49d00c222a64cc6e29b5303a12f053c7943daa0baf83469e508932cf) |
| Deploy Alice's badge | [0c913bda0b…](https://stellar.expert/explorer/testnet/tx/0c913bda0b73cbf4f4a1bdf33cd3335ec5a8fa37fe6afadc158a4b827cc97ca1) |
| Deploy Bob's badge | [62394b6a5f…](https://stellar.expert/explorer/testnet/tx/62394b6a5fbb23d8f79915785963a3769414c7706159a149ba9efddf53522f64) |
| Deploy Carol's badge | [8e2f6c1911…](https://stellar.expert/explorer/testnet/tx/8e2f6c1911ff306554d364b249294d802d6cdf9c33716cee4ea2d5b2ef54ed09) |
| Deploy Dave's badge | [343e560774…](https://stellar.expert/explorer/testnet/tx/343e560774167cde5143bd8637fcf426ab3d5b25d69a5d8f6aa693f8f0eb53c9) |
| Deploy admin account | [3b9548a103…](https://stellar.expert/explorer/testnet/tx/3b9548a1031e37738d1b5e98838c0f7e02770c0a5a631bb6bcdeef4a82834a66) |
| Deploy ops account | [a90fcc7ccb…](https://stellar.expert/explorer/testnet/tx/a90fcc7ccbab2163cef1fb462d27453cf12509409ee77843452768b893dbbd19) |
| Deploy payroll account | [527e9de991…](https://stellar.expert/explorer/testnet/tx/527e9de991301c7d0e166faf13ad87e142c3c975afe7105cb5d47039ad3b78f9) |
| Fund ops (600 XLM) | [bcc2f18c6e…](https://stellar.expert/explorer/testnet/tx/bcc2f18c6e237e6cb72213adb71a0b7a65340da8a8ce74b3189b2f598d7ba254) |
| Fund payroll (400 XLM) | [66dcd021e9…](https://stellar.expert/explorer/testnet/tx/66dcd021e97009faaee8f1398792e43aefb4a2595634ba6492d164082a07c69c) |
| Extend TTLs to ~60 days | [c457406dd4…](https://stellar.expert/explorer/testnet/tx/c457406dd431cf67e7a6d07b9e37d3a15157015d67b79c76fc020d6145143fbc) |

</details>

## How to run

Needs Node.js 22.12 or newer (the Stellar JS SDK requires it). Nothing else: the demo uploads the WASMs committed in `deployments/wasm`, funds new keys from Friendbot and runs on Testnet.

```bash
git clone https://github.com/Square-4/lanyard && cd lanyard
npm ci
npm run demo
```

`npm run demo` deploys a fresh org (four badges, three accounts) and runs the 14 steps above with new keys. It prints each step's transaction link or refusal reason and exits non-zero if anything differs from what's expected. It takes a few minutes, mostly waiting for ledgers. Your run is saved to `deployments/last-run.json`, and its keys to `.secrets/` (gitignored).

Then look at your org:

```bash
npm run status -- last     # badges and accounts, read from Testnet, in the terminal
npm run web                # the page, at http://127.0.0.1:5173/?run=last
```

`npm run status` and `npm run web` without `last` show the reference org.

**Contracts.** These need Rust with the `wasm32v1-none` target and [stellar-cli](https://github.com/stellar/stellar-cli) 30.x. The first build compiles the Soroban host and takes a while.

```bash
stellar contract build
node scripts/copy-wasm.mjs      # the team-account tests load the badge WASM from deployments/wasm
cargo test --workspace
cargo clippy --workspace --all-targets -- -D warnings
```

CI ([`.github/workflows/ci.yml`](.github/workflows/ci.yml)) runs the following on every push:
- format check, contract build, tests and clippy
- the CLI and web typecheck, and the web build

**TTL upkeep.** `node scripts/keys.cjs` shows how long each ledger entry of the reference deployment lives. `node scripts/extend.cjs` extends them, which needs the reference run's keys in `.secrets/`.

## Layout

```
contracts/badge          one per person: key, org, revoke; __check_auth delegates to the key
contracts/team-account   holds funds: member badges, two quorums, daily limits; tests in src/test.rs
cli/src/stellar.ts       building and signing nested CAP-71 auth entries, simulate → sign → re-simulate → send
cli/src/demo.ts          the 14-step lifecycle on Testnet
cli/src/status.ts        reads an org from Testnet
web/                     the read-only page (React + Vite), served by GitHub Pages
deployments/             testnet.json (reference run) and the deployed WASMs
scripts/                 copy-wasm, TTL keys and extend
```

## Limits (honest notes)

- **The org's admins are the root of trust.** Two of three admins can recover any badge to a key they choose. That's what makes lost-phone recovery work, and it also means admins can take over a badge. There is no delay or notice period yet. A production version should add a timelock on `recover`, so the badge owner can object, and emit a warning event when one starts.
- **Daily limits are per UTC calendar day** of the ledger time, not a rolling 24 hours. Someone with one badge can spend up to twice the limit across midnight.
- **Only `transfer` counts as everyday spending**, and only on tokens the org gave a limit. Everything else (`approve`, allowances, any other call) needs the large quorum. A `transfer` made inside another contract's call, such as a swap, counts against the limit like any other.
- **A revoked badge stays listed** on accounts until the org removes it, though it's refused everywhere at once. Add the replacement first, then remove the revoked badge.
- **The org can still lose its quorum, like any multisig.** Revoking happens on the badge, which doesn't know which accounts list it. If the admins revoke one of three admins and then a second loses their phone, no quorum is left to recover anyone. Add a replacement admin *before* revoking one. An admin also can't vote on a change to their own badge (the host won't re-enter a running contract), so the other admins must approve it.
- **"One person" means one key.** Two badges with the same key count once, but one person holding two badges with two different keys counts twice. The org decides who gets a badge, just as it decides who gets a login.
- **No wallet UI.** People sign through the CLI with plain Stellar keys. The web page only reads. A badge's key can be any contract account (for example a passkey wallet), but this repo only demonstrates G-account keys.
- **In the unit tests, a stand-in contract plays each person's key**: it always approves, so the tests check Lanyard's own rules, not signatures. The Testnet run uses real ed25519 signatures through the whole account → badge → key chain.
- At most 16 members per account. Amounts are in the token's smallest unit, and the demo uses XLM through its Stellar Asset Contract.
- Testnet only and **unaudited**. Don't hold real funds with it.

## License

MIT, see [LICENSE](LICENSE).
