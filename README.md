# Lanyard

**Team accounts on Stellar that trust people, not keys.**

Each person gets one *badge*: a small contract that says who they are, which org vouches for them and which key they use today. Team accounts (Ops, Payroll, the org's admin account) list badges, never keys. When a payment needs approval, the account delegates the check to the badges attached to it, and each badge delegates to its person's current key. This uses Protocol 27's delegated auth for custom accounts ([CAP-71](https://github.com/stellar/stellar-protocol/blob/master/core/cap-0071.md)).

So the three things that normally mean editing every account a person is on happen **once**, on the badge:

| Event | What you do | What happens on every account |
|---|---|---|
| New phone | The person rotates their badge to the new key (old and new key both sign) | New key works, old key is refused |
| Lost phone | Two admins start a recovery. The badge pauses at once and moves to the new key after a notice period, unless the person objects | Lost key refused from the first moment, new key works after the notice |
| Someone leaves | Two admins revoke the badge | Refused everywhere from that ledger on, including accounts nobody has touched |

**Try it in your browser, no wallet needed: https://square-4.github.io/lanyard/#try**

It opens an org of your own on Testnet in under a minute. Then you pay bills, lose phones and fire people, and see what the network allows. The keys are made in the tab and forgotten when you close it.

![An org opened in the browser: the guided tour and the payment form](docs/screenshots/try-it.jpg)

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
- `__check_auth` requires every attached badge to be a member, **no two of them forwarding to the same key**, and at least:
  - `threshold` badges for **everyday** calls: only `transfer` on a token that has a daily limit, while today's total (UTC day of the ledger time) stays within it;
  - `large_threshold` badges for **everything else**: over-limit payments, tokens without a limit, `approve` and every other call, calls on the account itself, and creating contracts.
- **A look-alike can't vote.** A contract could copy a badge's interface and approve anything. So each account is created with the hash of the real badge code and checks it at every approval, not only when a member is added.
- Every approval emits an `Approved` event with the badges that signed, in the same transaction as the payment: the audit trail is on chain.
- A spend is recorded against today's limit whenever a payment fits in it, whoever approves. A payment that would go over the limit (so needs the large quorum) doesn't use it up.
- Members must be badges of the account's own org, so every member can be recovered and revoked by that org.
- Members, policy and limits are changed only by the `org`, normally the admin team account, which is itself a quorum of badges. So when a member is revoked, the admins can replace them.
- The constructor, `remove_member` and `set_policy` refuse a setup in which the working badges (not revoked, different keys) can't reach the large quorum.
- Badges and accounts top up their own storage TTL to about 30 days when they approve something, so one used every month does not expire.

In the reference org, the admin account's address is computed before it is deployed. That way each badge can name it as its org, and the admin account names itself.

## Security model

Each claim is backed by one of the 38 tests in [`contracts/team-account/src/test.rs`](contracts/team-account/src/test.rs). The tests build real CAP-71 auth entries (account → badges → keys) and run them in the host's enforcing mode against the real badge WASM. Refusal tests check the exact contract error code, not just "it failed".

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
| Members must be badges of this org (`WrongOrg`); a bare key isn't accepted (`NotABadge`) | `members_must_be_badges_of_this_org` |
| A contract posing as a badge can't be added, can't vote, and can be removed (`NotABadge`) | `a_contract_posing_as_a_badge_is_never_a_member` |
| Every approval records who approved it | `every_approval_leaves_a_record_of_who_approved` |
| Accounts and badges in use don't expire | `using_an_account_keeps_it_and_its_badges_from_expiring` |
| An admin can't approve a change to their own badge; the others can | `an_admin_cannot_approve_changes_to_their_own_badge` |
| The constructor rejects unusable policies, duplicates, negative limits and foreign badges | `constructor_rejects_unusable_policies` |

Why attached badges can't be faked: the list of delegates in a CAP-71 entry isn't signed. Each badge and each key, though, checks the same payload, so a submitter can leave delegates *out* (which only makes the check fail) but can't add one that didn't approve.

## Verify it in 5 minutes

1. Open [Try it yourself](https://square-4.github.io/lanyard/#try) and press **Do it** through the nine steps of the tour. Each result links to its transaction or names the contract error that refused it. Afterwards, press **Lost phone** on Carol, then **Carol refuses**.
2. Look at the [reference org](https://square-4.github.io/lanyard/). People and accounts are read from Testnet when the page loads, and the history links to stellar.expert. In step 10, Bob's *new* phone pays from Ops, and Ops was never edited.
3. Run the same thing from the command line (`npm ci && npm run demo`, below). It deploys a fresh org and stops loudly if any step doesn't end exactly as expected, including the reason for each refusal.
4. Run the contract tests (`cargo test --workspace`).

![Team accounts and the lifecycle log of the reference org](docs/screenshots/accounts-and-history.jpg)

## Testnet deployment

Reference run of 22 Dec 2026 (`npm run demo -- --publish`). Everything is in [`deployments/testnet.json`](deployments/testnet.json). Storage TTLs were extended to about 60 days with `scripts/extend.cjs`.

**Contract code** (the same bytes as [`deployments/wasm/`](deployments/wasm); `stellar contract build` reproduces them)

| WASM | sha256 / hash on chain |
|---|---|
| badge | `5fa4bf31d1a4724b2cde6f967f22b184c3885f8cdaeeacb20c72a716e7ee2839` |
| team account | `2a0218b2f41251ee16cab0e3fbacb3aa1112107776ef8047bd7688eae1febd0f` |

**Contracts**

| Contract | ID |
|---|---|
| Badge: Alice (finance) | [`CAVD2UICPNMWXCUTAD72YKUGW24VLDSBDUDBCKR3X2Z6542SRAVPRWW3`](https://stellar.expert/explorer/testnet/contract/CAVD2UICPNMWXCUTAD72YKUGW24VLDSBDUDBCKR3X2Z6542SRAVPRWW3) |
| Badge: Bob (engineering) | [`CB7A5B7CWOYPUP3Y2FIMURSBUIADKOHMMD6IRRFLJ6XWSFC4ABV2TPWA`](https://stellar.expert/explorer/testnet/contract/CB7A5B7CWOYPUP3Y2FIMURSBUIADKOHMMD6IRRFLJ6XWSFC4ABV2TPWA) |
| Badge: Carol (CEO) | [`CBUIOS7HXJNTABDG4DMB4F3HLGTU52URRRG7RQ2EPY5VKS3WIWEDDTZZ`](https://stellar.expert/explorer/testnet/contract/CBUIOS7HXJNTABDG4DMB4F3HLGTU52URRRG7RQ2EPY5VKS3WIWEDDTZZ) |
| Badge: Dave (ops) | [`CBTLD3Y3CUJEDSNY6LMYOGVDTKOKLX3UZXIYBP3BUPH3FB5Q2SUEIISD`](https://stellar.expert/explorer/testnet/contract/CBTLD3Y3CUJEDSNY6LMYOGVDTKOKLX3UZXIYBP3BUPH3FB5Q2SUEIISD) |
| Admin account (org root, 2 of 3) | [`CBGTMTI7ERGNBP5IRZPX3B6RVXMF5S2M57GYSHC3VUCOWWDAR63OK7RY`](https://stellar.expert/explorer/testnet/contract/CBGTMTI7ERGNBP5IRZPX3B6RVXMF5S2M57GYSHC3VUCOWWDAR63OK7RY) |
| Ops account (1 up to 100 XLM/day, else 2) | [`CCR262GCC3QFS54NHVQWWMXPTNMYKZKWP5S2JLF3WS2ONFT52ANE7T6U`](https://stellar.expert/explorer/testnet/contract/CCR262GCC3QFS54NHVQWWMXPTNMYKZKWP5S2JLF3WS2ONFT52ANE7T6U) |
| Payroll account (1 up to 100 XLM/day, else 2) | [`CCCX7D5Q2BZF6PPFDSXMTICFRAHUDYAOG5ZGIPV5XI7IPOUHSJ6N4742`](https://stellar.expert/explorer/testnet/contract/CCCX7D5Q2BZF6PPFDSXMTICFRAHUDYAOG5ZGIPV5XI7IPOUHSJ6N4742) |

**Lifecycle.** Thirteen transactions, plus six refusals. A refusal means the Testnet RPC ran the account's and badges' checks and returned that contract error, so no transaction was sent.

| # | Step | Approved by | Result |
|---|---|---|---|
| 1 | Dave pays a 25 XLM bill from Ops on his own | Dave | [d0174bad60…](https://stellar.expert/explorer/testnet/tx/d0174bad60ff3dd1d24b2ef230816fea9fafa6387c947333e1bcee40e5a19dda) |
| 2 | Dave tries to pay 150 XLM on his own, over the 100 XLM daily limit | Dave | refused: `NotEnoughSigners` |
| 3 | Dave pays 20 XLM from Payroll with the same badge | Dave | [cbe353bfe7…](https://stellar.expert/explorer/testnet/tx/cbe353bfe731170e046d8607403156d67f27e76de1b9d62bb8d7cd03ae66959a) |
| 4 | Two admins start moving Bob's badge to a new phone | Alice + Carol | [af0eeef973…](https://stellar.expert/explorer/testnet/tx/af0eeef9730ee5d592789e8b8e440cbfe107ddb83afd722a60396ba2d9de6936) |
| 5 | Whoever has Bob's lost phone tries to pay from Ops | Bob's lost phone | refused: `RecoveryPending` |
| 6 | Someone tries to finish the recovery before the notice is over | anyone | refused: `TooEarly` |
| 7 | Meanwhile Alice gets a new phone and moves her own badge to it | Alice | [692c09cbb8…](https://stellar.expert/explorer/testnet/tx/692c09cbb8fa051ee459c9a834c69d76bc2fd5553be2c266a19c371831bd1973) |
| 8 | The notice is over: Bob's badge moves to his new phone | anyone | [3fb632fd05…](https://stellar.expert/explorer/testnet/tx/3fb632fd05dffa7fb56bf24b8388fc6c0a2aca6f0e7dc7b854002eb86fc7f910) |
| 9 | Bob's lost phone tries again | Bob's lost phone | refused: `WrongKey` |
| 10 | Bob's new phone pays 10 XLM from Ops, which nobody edited | Bob | [27c8b5740d…](https://stellar.expert/explorer/testnet/tx/27c8b5740d995247501389da8e761af18a7d9e7f8608c3cd5c2e45efb1174006) |
| 11 | Bob and Dave approve the 150 XLM payment together | Bob + Dave | [f465942c62…](https://stellar.expert/explorer/testnet/tx/f465942c623dcfc84813a0d743eed70d242b6842e6e2d7cad8501d57bf53ed20) |
| 12 | Alice and Bob start moving Carol's badge without asking her | Alice + Bob | [769f4b4145…](https://stellar.expert/explorer/testnet/tx/769f4b4145d97cccc7e4728aa92482eeaf462f506cbe49649048b86f9dff6dba) |
| 13 | Carol sees the notice and refuses, with the phone she still has | Carol | [506f9a5e8c…](https://stellar.expert/explorer/testnet/tx/506f9a5e8c94b36ab876174a82025b65f1f4d380b48114691861b5c4a1fb5350) |
| 14 | Two admins revoke Dave's badge, once | Alice + Carol | [d381060d7a…](https://stellar.expert/explorer/testnet/tx/d381060d7a3e99031d418abd3a8ac86244c434c08b6f0164c08d887fd33f554e) |
| 15 | Dave tries to pay from Ops | Dave | refused: `Revoked` |
| 16 | Dave tries to pay from Payroll | Dave | refused: `Revoked` |
| 17 | The admins put Carol on Payroll in his place | Alice + Bob | [f2c82fe2db…](https://stellar.expert/explorer/testnet/tx/f2c82fe2db3f452627a0312dd97f407fe8d7551067ea7faa3ecb57f50b61493c) |
| 18 | The admins take Dave off Payroll | Alice + Bob | [3dacbfd238…](https://stellar.expert/explorer/testnet/tx/3dacbfd23861304f6a0a0d75ca8e21c8b2d8d3b9b4438c60f01945fdc4653bf0) |
| 19 | Alice and Carol pay a 150 XLM invoice from Payroll | Alice + Carol | [d664a0af49…](https://stellar.expert/explorer/testnet/tx/d664a0af4970f2a90777e97dc2458dc1ea4d72ff91d254b38b0af96f6dd5d7e1) |

From step 9 on, "Alice" and "Bob" are the new phones from steps 7 and 8. No account was edited for either change. The notice period is 30 seconds in this run, so the demo can wait for it; a real org would use a day or more.

<details>
<summary>Setup transactions</summary>

| Step | Transaction |
|---|---|
| Create people and vendor accounts | [bd0d468147…](https://stellar.expert/explorer/testnet/tx/bd0d468147f451010fca5d96ef0df6e7961aed51ef126b04fd7a7f7f01814817) |
| Upload badge WASM | [dc7959aad1…](https://stellar.expert/explorer/testnet/tx/dc7959aad1e25e9fcf2f0aa741d4410955ecfa75a4c0845b843bb3a6291c4b19) |
| Upload team account WASM | [184b0da50c…](https://stellar.expert/explorer/testnet/tx/184b0da50cf576f5ce9b99afc4e3bdbaa29e37ce1ced49f2b2caf22862b105fc) |
| Deploy Alice's badge | [644ec078cd…](https://stellar.expert/explorer/testnet/tx/644ec078cddb1019843cfa6944c03fcfdeb2f39490e019e49e0548c47d33dc27) |
| Deploy Bob's badge | [6603751615…](https://stellar.expert/explorer/testnet/tx/6603751615793747d7e615f850091d8a3f9f445395692fd2ce6d9aeebc927dd1) |
| Deploy Carol's badge | [874a70e759…](https://stellar.expert/explorer/testnet/tx/874a70e75918ae48908a5cad311c578ebf296113d4f8d317a0d27809aa9d8f48) |
| Deploy Dave's badge | [90e1eacb76…](https://stellar.expert/explorer/testnet/tx/90e1eacb76acf7edc040ea1c61b162f8d4050e823d7101e71fd2a208c56e7129) |
| Deploy payroll account | [6ddbc1bd24…](https://stellar.expert/explorer/testnet/tx/6ddbc1bd247a9d20962ed01b55e678a3b8bdc705d3eb7fcc5093d352e6f7b25c) |
| Deploy admin account | [e52a3ef95e…](https://stellar.expert/explorer/testnet/tx/e52a3ef95ebc52fa1e987f9ac76d407f4adce0189128f3a86b806521249b41b8) |
| Deploy ops account | [ec32281d57…](https://stellar.expert/explorer/testnet/tx/ec32281d5766a7e3b38558b2481d26fbe6fe9c66077c1adc9ec8b6a786ebd6d5) |
| Fund ops (600 XLM) | [0c6e1ff8ac…](https://stellar.expert/explorer/testnet/tx/0c6e1ff8ac2d6dab29a18a1e99b29d3b1b064742f726c1b7a7fd73f27203ea50) |
| Fund payroll (400 XLM) | [8812aed2b9…](https://stellar.expert/explorer/testnet/tx/8812aed2b97c3239b0e456daa7fd7ad21c8eb893ccd6b8beb273eb5f5c1b9981) |
| Extend TTLs to ~60 days | [6ca0e3c0ce…](https://stellar.expert/explorer/testnet/tx/6ca0e3c0ceaf9c4a7d792cbe448a55ac63271c4105deb07652ad5bbf3975c9bd) |

</details>

## How to run

Needs Node.js 22.12 or newer (the Stellar JS SDK requires it). Nothing else: the demo uses the WASMs committed in `deployments/wasm` (and uploads them if Testnet doesn't have them), funds new keys from Friendbot and runs on Testnet.

```bash
git clone https://github.com/Square-4/lanyard && cd lanyard
npm ci
npm run demo
```

`npm run demo` deploys a fresh org (four badges, three accounts) and runs the 19 steps above with new keys. It prints each step's transaction link or refusal reason and exits non-zero if anything differs from what's expected. It takes two to three minutes, mostly waiting for ledgers. Your run is saved to `deployments/last-run.json`, and its keys to `.secrets/` (gitignored).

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
- the SDK, CLI and web typecheck, and the web build

**TTL upkeep.** `node scripts/keys.cjs` shows how long each ledger entry of the reference deployment lives. `node scripts/extend.cjs` extends them, which needs the reference run's keys in `.secrets/`.

## Layout

```
contracts/badge          one per person: key, org, recovery, revoke; __check_auth delegates to the key
contracts/team-account   holds funds: member badges, two quorums, daily limits; tests in src/test.rs
sdk/src/stellar.ts       building and signing nested CAP-71 auth entries, simulate → sign → re-simulate → send
sdk/src/org.ts           create an org and use it: pay, rotate, recover, refuse, revoke, change members
sdk/src/state.ts         read a whole org from the ledger in one RPC call
cli/                     `npm run demo` (the 19 steps) and `npm run status`, on top of the SDK
web/                     the page (React + Vite, on GitHub Pages), on top of the same SDK
deployments/             testnet.json (reference run) and the deployed WASMs
scripts/                 copy-wasm, TTL keys and extend
```

## Limits (honest notes)

- **The org's admins are still the root of trust.** The notice period lets a person veto a quiet takeover of their badge. But two admins can always revoke a badge, issue a new one and list that instead. That is visible on chain, and it is what makes offboarding work.
- **Lost key: recover. Stolen key: revoke.** The veto belongs to whoever holds the current key, and the contract can't tell a thief from the owner. A thief who acts can cancel the recovery and end the pause. A revoke can't be cancelled.
- **Someone has to notice.** The veto only helps if the person hears about the recovery. The badge emits `RecoveryStarted` for that, but this repo has no notifier. A notice period of 0 is allowed and means no veto.
- **Check a badge before adding it.** Anyone can deploy a genuine badge that names your org, with a key of their own. It has no power until two admins list it, so they should compare its key first (`info`).
- **The badge code is fixed per account.** There is no upgrade path: a new badge version means new accounts. In exchange, nobody can swap the code under a member.
- **Daily limits are per UTC calendar day** of the ledger time, not a rolling 24 hours. Someone with one badge can spend up to twice the limit across midnight.
- **Only `transfer` counts as everyday spending**, and only on tokens the org gave a limit. Everything else (`approve`, allowances, any other call) needs the large quorum. A `transfer` made inside another contract's call, such as a swap, counts against the limit like any other.
- **A revoked badge stays listed** on accounts until the org removes it, though it's refused everywhere at once. Add the replacement first, then remove the revoked badge.
- **The org can still lose its quorum, like any multisig.** Revoking happens on the badge, which doesn't know which accounts list it. If the admins revoke one of three admins and then a second loses their phone, no quorum is left to recover anyone. Add a replacement admin *before* revoking one. An admin also can't vote on a change to their own badge (the host won't re-enter a running contract), so the other admins must approve it.
- **"One person" means one key.** Two badges with the same key count once, but one person holding two badges with two different keys counts twice. The org decides who gets a badge, just as it decides who gets a login.
- **No wallet integration.** The browser demo and the CLI sign with throwaway keys they make themselves, and one tab plays all four people. In a real org each person signs on their own device; CAP-71 entries can be passed around for that, but this repo doesn't include that hand-over. A badge's key can be any contract account (for example a passkey wallet), but this repo only demonstrates G-account keys.
- **In the unit tests, a stand-in contract plays each person's key**: it always approves, so the tests check Lanyard's own rules, not signatures. The Testnet run uses real ed25519 signatures through the whole account → badge → key chain.
- At most 16 members per account. Amounts are in the token's smallest unit, and the demo uses XLM through its Stellar Asset Contract.
- Testnet only and **unaudited**. Don't hold real funds with it.

## License

MIT, see [LICENSE](LICENSE).
