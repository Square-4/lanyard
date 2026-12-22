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

**Bring your phone.** Press *Show the code*, scan it, and Bob's badge moves to a passkey on your phone. From then on Bob approves with your fingerprint or face: ask for a payment on the computer, approve it on the phone. No app, no wallet, and no server in between.

![A payment asked for on a computer and approved on a phone](docs/screenshots/phone.gif)

## The problem

A team's money on Stellar usually sits in multisig accounts: classic accounts with several signers, or smart accounts with a signer list. Either way, **each account stores each person's key**. An org with five shared accounts and twelve people has dozens of (account, key) pairs, and every staff change has to be applied to all of them:

- A phone is lost, so its key is removed from every account it is on, each change needing that account's quorum. Missing one leaves a live key behind.
- Someone leaves. Same again, and the account they were the second signer on may now be unable to reach its quorum at all.
- Someone gets a new laptop. Same again, for no security reason at all.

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
- `__check_auth` requires every attached badge to be a member, **no two of them forwarding to the same key**, and at least:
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

## Security model

Each claim is backed by a test: 39 in [`contracts/team-account/src/test.rs`](contracts/team-account/src/test.rs) and 7 in [`contracts/passkey/src/test.rs`](contracts/passkey/src/test.rs). The team account's tests build real CAP-71 auth entries (account → badges → keys) and run them in the host's enforcing mode against the real badge WASM. Refusal tests check the exact contract error code, not just "it failed".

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

Why attached badges can't be faked: the list of delegates in a CAP-71 entry isn't signed. Each badge and each key, though, checks the same payload, so a submitter can leave delegates *out* but can't add one that didn't approve. Leaving one out either makes the check fail or, if more people signed than were needed, drops the extra name from the `Approved` event.

## Verify it in 5 minutes

1. Open [Try it yourself](https://square-4.github.io/lanyard/#try) and press **Do it** through the nine steps of the tour. Each result links to its transaction or names the contract error that refused it. Afterwards, press **Lost phone** on Carol, then **Carol refuses**.
2. On the same page, press **Show the code** and scan it with a phone (or press *Open it in a new tab*, which uses this computer's fingerprint reader or PIN). Take Bob's badge, then press **Ask Bob to approve a payment** and approve it on the phone. Press **Lost phone** on Bob, and the phone lets you refuse.
3. Look at the [reference org](https://square-4.github.io/lanyard/). People and accounts are read from Testnet when the page loads, and the history links to stellar.expert. In step 10, Bob's *new* phone pays from Ops, and Ops was never edited.
4. Run the same thing from the command line (`npm ci && npm run demo`, below). It deploys a fresh org and stops loudly if any step doesn't end exactly as expected, including the reason for each refusal.
5. Run the contract tests (`cargo test --workspace`).

![Team accounts and the lifecycle log of the reference org](docs/screenshots/accounts-and-history.jpg)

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

## Testnet deployment

Reference run of 22 Dec 2026 (`npm run demo -- --publish`). Everything is in [`deployments/testnet.json`](deployments/testnet.json). Storage TTLs were extended to about 60 days with `scripts/extend.cjs`.

**Contract code** (the same bytes as [`deployments/wasm/`](deployments/wasm); `stellar contract build` reproduces them)

| WASM | sha256 / hash on chain |
|---|---|
| badge | `5fa4bf31d1a4724b2cde6f967f22b184c3885f8cdaeeacb20c72a716e7ee2839` |
| passkey | `d91c95b8d2b62b329e168a795744fa93320fed3210b7b39faaa93ed80a9d7dd4` |
| team account | `4f953415e62ad57c9704b1d1a49067d3f50dfd455f6577f276c26cc28eeebd3c` |

**Contracts**

| Contract | ID |
|---|---|
| Badge: Alice (finance) | [`CAGJFUFKO4BEJPY3SAXLWVPRP52P7QN64UVRGJCUAX3SSBBRN7FGAHHC`](https://stellar.expert/explorer/testnet/contract/CAGJFUFKO4BEJPY3SAXLWVPRP52P7QN64UVRGJCUAX3SSBBRN7FGAHHC) |
| Badge: Bob (engineering) | [`CAXY5DX2CUXM3SEMPOEFUN6BS5SRSD6JHCCI6LW5WJCM6SZSAMUSA6ZP`](https://stellar.expert/explorer/testnet/contract/CAXY5DX2CUXM3SEMPOEFUN6BS5SRSD6JHCCI6LW5WJCM6SZSAMUSA6ZP) |
| Badge: Carol (CEO) | [`CA6RQVRPHJXXOQBB2TOA5KO3TEUUTXCM6INGYEJLM4JDZ6FL75CUVEHR`](https://stellar.expert/explorer/testnet/contract/CA6RQVRPHJXXOQBB2TOA5KO3TEUUTXCM6INGYEJLM4JDZ6FL75CUVEHR) |
| Badge: Dave (ops) | [`CB6MAIZ3OBLEILLEMJ426PW33FRWHNREPBX6X6OCGXYTAXPX7RMXN2P3`](https://stellar.expert/explorer/testnet/contract/CB6MAIZ3OBLEILLEMJ426PW33FRWHNREPBX6X6OCGXYTAXPX7RMXN2P3) |
| Admin account (org root, 2 of 3) | [`CCQ4L4HG6E5LTM4CNGRACDINGQISICIRIGYXQDTE4MXNV4SPPJC7VDSR`](https://stellar.expert/explorer/testnet/contract/CCQ4L4HG6E5LTM4CNGRACDINGQISICIRIGYXQDTE4MXNV4SPPJC7VDSR) |
| Ops account (1 up to 100 XLM/day, else 2) | [`CBHMZ6NFGKQ3MEB72OQWOBCR5JCDYQHAQOOWKRCGVYBS5VE5IEMBUUQF`](https://stellar.expert/explorer/testnet/contract/CBHMZ6NFGKQ3MEB72OQWOBCR5JCDYQHAQOOWKRCGVYBS5VE5IEMBUUQF) |
| Payroll account (1 up to 100 XLM/day, else 2) | [`CD7SGQXFGPNSDBP2S7VL7KG4MLZUGDROEC4B3224U2OCNLB6PYBJO42I`](https://stellar.expert/explorer/testnet/contract/CD7SGQXFGPNSDBP2S7VL7KG4MLZUGDROEC4B3224U2OCNLB6PYBJO42I) |

**Lifecycle.** Fifteen transactions, plus seven refusals. A refusal means the Testnet RPC ran the account's and badges' checks and returned that contract error, so no transaction was sent.

| # | Step | Approved by | Result |
|---|---|---|---|
| 1 | Dave pays a 25 XLM bill from Ops on his own | Dave | [9328f1582a…](https://stellar.expert/explorer/testnet/tx/9328f1582a290c53937142301912ba9aba99b22263ffe0468a0ad12503fc15b5) |
| 2 | Dave tries to pay 150 XLM on his own, over the 100 XLM daily limit | Dave | refused: `NotEnoughSigners` |
| 3 | Dave pays 20 XLM from Payroll with the same badge | Dave | [ce5d691b4a…](https://stellar.expert/explorer/testnet/tx/ce5d691b4af7546ebd2eaf8dd1c5495f085bf199d2251ad474866ea78defd683) |
| 4 | Two admins start moving Bob's badge to a new phone | Alice + Carol | [18a115cbec…](https://stellar.expert/explorer/testnet/tx/18a115cbeccac33cd337de8175c21aaae125dbcc3f47d4e458dc8a336d948080) |
| 5 | Whoever has Bob's lost phone tries to pay from Ops | Bob's lost phone | refused: `RecoveryPending` |
| 6 | Someone tries to finish the recovery before the notice is over | anyone | refused: `TooEarly` |
| 7 | Meanwhile Alice gets a new phone and moves her own badge to it | Alice | [2d9211815d…](https://stellar.expert/explorer/testnet/tx/2d9211815de2608ed1d45d49751ebbb61243418b20899365a4038dfb5857421d) |
| 8 | The notice is over: Bob's badge moves to his new phone | anyone | [4f3c79e257…](https://stellar.expert/explorer/testnet/tx/4f3c79e25735a9cc2ebaa9200132306937fb58a038f13ab26d13f14294f2e71d) |
| 9 | Bob's lost phone tries again | Bob's lost phone | refused: `WrongKey` |
| 10 | Bob's new phone pays 10 XLM from Ops, which nobody edited | Bob | [cd71fbba50…](https://stellar.expert/explorer/testnet/tx/cd71fbba503d6c8d95af9aac1dbdb3e3769f1d6ae9b635189ded871104b4cfb6) |
| 11 | Bob and Dave approve the 150 XLM payment together | Bob + Dave | [92f499252f…](https://stellar.expert/explorer/testnet/tx/92f499252f4601e8f3f1293715329b63fe38d98b1a6903581fae9776ae780551) |
| 12 | Bob moves his badge from a Stellar key to a passkey | Bob | [6f387c2590…](https://stellar.expert/explorer/testnet/tx/6f387c259008aaa5628dc9e9922d2899c767fa386a93dc2d65e78c3370aeab4d) |
| 13 | Dave asks for 120 XLM from Ops and tries to send it before Bob approves | Dave | refused: `NotEnoughSigners` |
| 14 | Bob gets the request as a link, adds his approval and sends it | Dave + Bob | [a1c393fb72…](https://stellar.expert/explorer/testnet/tx/a1c393fb723e7f5a06a343b6961662aa3714286bb76898e630b27d01a786471e) |
| 15 | Alice and Bob start moving Carol's badge without asking her | Alice + Bob | [6685028db0…](https://stellar.expert/explorer/testnet/tx/6685028db0ce3c9e5d844e6c25269513f6cacbb775c49438ab451d8b5c5a0889) |
| 16 | Carol sees the notice and refuses, with the phone she still has | Carol | [78453e1e1c…](https://stellar.expert/explorer/testnet/tx/78453e1e1c124b228f207ce84259744a70c82be66815dbe432c1e1f70455a163) |
| 17 | Two admins revoke Dave's badge, once | Alice + Carol | [5a2be1c201…](https://stellar.expert/explorer/testnet/tx/5a2be1c201b17718adedd44db6ff1f69e5acdcff257304399ac9bb75fa6987d2) |
| 18 | Dave tries to pay from Ops | Dave | refused: `Revoked` |
| 19 | Dave tries to pay from Payroll | Dave | refused: `Revoked` |
| 20 | The admins put Carol on Payroll in his place | Alice + Bob | [8e080fd08c…](https://stellar.expert/explorer/testnet/tx/8e080fd08cfa96a4d67b7d862ad9b8871540e5fc2d6f4dceac2ca889998a3aee) |
| 21 | The admins take Dave off Payroll | Alice + Bob | [0778453da9…](https://stellar.expert/explorer/testnet/tx/0778453da91d03254429bf9fdabec14cbfdf63b30554a983aa424cc5ca1ef1e3) |
| 22 | Alice and Carol pay a 150 XLM invoice from Payroll | Alice + Carol | [ee187c6cf7…](https://stellar.expert/explorer/testnet/tx/ee187c6cf70f54dbc62d56cf10325880316a1de4bc059376a9836daae234e914) |

From step 9 on, "Alice" and "Bob" are the new phones from steps 7 and 8, and from step 12 on Bob's is a passkey. No account was edited for any of these changes. In this run the passkey is a key of the same kind held by the script, since a command line has no fingerprint reader; on the live page it is a real one. The notice period is 30 seconds in this run, so the demo can wait for it; a real org would use a day or more.

<details>
<summary>Setup transactions</summary>

| Step | Transaction |
|---|---|
| Create people and vendor accounts | [bb23a4c72b…](https://stellar.expert/explorer/testnet/tx/bb23a4c72b566f57a0750305ae533869da814ab349ec0f534d30be5dcb03216e) |
| Deploy Bob's badge | [305d5f3149…](https://stellar.expert/explorer/testnet/tx/305d5f3149a59474467abc035548453e5fd624d5303885ae0865372255d37576) |
| Deploy Alice's badge | [8db8b3d7a3…](https://stellar.expert/explorer/testnet/tx/8db8b3d7a3cef15dc4e1b023f3c626f1632019fa9c69915a43e2b0386b20b0de) |
| Deploy Dave's badge | [a5e3cd1668…](https://stellar.expert/explorer/testnet/tx/a5e3cd16685acaa8956ebaef592f6940b148492059ef2045d505b3d4cf004c22) |
| Deploy Carol's badge | [b4af5c12a6…](https://stellar.expert/explorer/testnet/tx/b4af5c12a6b3c432b8cedb19809c7caab3e5d59c4bbd19f12e8850c0cc1dbf81) |
| Deploy payroll account | [771c22823a…](https://stellar.expert/explorer/testnet/tx/771c22823a2e16e940a9583aec1e83e72c17760d429a72d485b2a7d968f64cb5) |
| Deploy admin account | [65ac036a24…](https://stellar.expert/explorer/testnet/tx/65ac036a2429df8cd350bf1e558f442c5c5840220e3c614695501e2981a36911) |
| Deploy ops account | [8104d27c08…](https://stellar.expert/explorer/testnet/tx/8104d27c08171cf6269ba33ee69d332c1a3f5f13831ab76e33a9a8022a7800af) |
| Fund ops (600 XLM) | [5f214f5e17…](https://stellar.expert/explorer/testnet/tx/5f214f5e170195070bac0f79d6f169704a69dfd5cdac68ae742bf23cb85ab8eb) |
| Fund payroll (400 XLM) | [86c0e79c4b…](https://stellar.expert/explorer/testnet/tx/86c0e79c4bdb4b1e0ff0e44754a8b2ad314ad5d6ff7884414bb1ea06e36c2863) |
| Extend TTLs to ~60 days | [489199f965…](https://stellar.expert/explorer/testnet/tx/489199f96541f0b96eb4c1ab4d5dc58ca5344e106780eb5c746024badab57508) |

</details>

## How to run

Needs Node.js 22.12 or newer (the Stellar JS SDK requires it). Nothing else: the demo uses the WASMs committed in `deployments/wasm` (and uploads them if Testnet doesn't have them), funds new keys from Friendbot and runs on Testnet.

```bash
git clone https://github.com/Square-4/lanyard && cd lanyard
npm ci
npm run demo
```

`npm run demo` deploys a fresh org (four badges, three accounts) and runs the 22 steps above with new keys. It prints each step's transaction link or refusal reason and exits non-zero if anything differs from what's expected. It takes two to three minutes, mostly waiting for ledgers. Your run is saved to `deployments/last-run.json`, and its keys to `.secrets/` (gitignored).

Then look at your org:

```bash
npm run status -- last     # badges and accounts, read from Testnet, in the terminal
npm run web                # the page, at http://localhost:5173/?run=last
```

`npm run status` and `npm run web` without `last` show the reference org.

Two more things to run:

```bash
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
- the SDK, CLI and web typecheck, and the web build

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
sdk/src/state.ts         read a whole org from the ledger in one RPC call
cli/                     `npm run demo` (the 22 steps), `demo:openzeppelin` and `status`, on top of the SDK
web/                     the page (React + Vite, on GitHub Pages), on top of the same SDK; Phone.tsx is the phone's side
examples/openzeppelin    OpenZeppelin's smart account, unmodified, for the demo above
deployments/             testnet.json (reference run) and the deployed WASMs
scripts/                 the two-browser test, copy-wasm, TTL keys and extend
```

## Limits (honest notes)

- **The org's admins are still the root of trust.** The notice period lets a person veto a quiet takeover of their badge. But two admins can always revoke a badge, issue a new one and list that instead. That is visible on chain, and it is what makes offboarding work.
- **Lost key: recover. Stolen key: revoke.** The veto belongs to whoever holds the current key, and the contract can't tell a thief from the owner. A thief who acts can cancel the recovery and end the pause. A revoke can't be cancelled.
- **Someone has to notice.** The veto only helps if the person hears about the recovery. The badge emits `RecoveryStarted` for that, but this repo has no notifier. A notice period of 0 is allowed and means no veto.
- **Check a badge before adding it.** Anyone can deploy a genuine badge that names your org, with a key of their own. It has no power until two admins list it, so they should compare its key first (`info`).
- **Don't list a badge that borrows its code.** Since CAP-85 a contract can run code through a reference that someone else controls. Such a badge shows the right code hash, but the reference's owner could swap the code for a moment, undo a revoke, and swap it back. Contracts can't tell the difference; the ledger entry can. The SDK refuses to add such a badge, and `npm run status` and the page flag it. A badge deployed the normal way can never change its code.
- **The badge code is fixed per account.** There is no upgrade path: a new badge version means new accounts.
- **Shared code needs rent.** Badges and accounts keep their own entries alive, but not the contract code they all share, because one payer would then be charged for everyone (26 XLM for 30 days on Testnet). Anyone can extend it (`scripts/extend.cjs`). If it does lapse, nothing is lost: the next transaction has to restore it, and pays for that.
- **Daily limits are per UTC calendar day** of the ledger time, not a rolling 24 hours. Someone with one badge can spend up to twice the limit across midnight.
- **Only `transfer` counts as everyday spending**, and only on tokens the org gave a limit. Everything else (`approve`, allowances, any other call) needs the large quorum. A `transfer` made inside another contract's call, such as a swap, counts against the limit like any other.
- **A revoked badge stays listed** on accounts until the org removes it, though it's refused everywhere at once. Add the replacement first, then remove the revoked badge.
- **The org can still lose its quorum, like any multisig.** Revoking happens on the badge, which doesn't know which accounts list it. If the admins revoke one of three admins and then a second loses their phone, no quorum is left to recover anyone. Add a replacement admin *before* revoking one. An admin also can't vote on a change to their own badge (the host won't re-enter a running contract), so the other admins must approve it.
- **"One person" means one key.** Two badges with the same key count once, but one person holding two badges with two different keys counts twice. The org decides who gets a badge, just as it decides who gets a login.
- **It is a demo org, not a product.** On the page only Bob can move to a real phone; one tab plays the other three. Requests travel as links that people send each other: there are no notifications and no inbox.
- **An invitation is a secret until it is used.** The link that hands over a badge carries the badge's temporary key, so whoever opens it first becomes Bob. Taking the badge replaces that key, and the link stops working. Send it like you would send a password reset.
- **The passkey contract doesn't check which website asked.** Browsers only let a site use passkeys made for it, and that is what this relies on. It also ignores the signature counter, as synced passkeys always report 0.
- **Passkeys belong to the site's address.** If the page moved to another domain, people would need new passkeys, so new keys on their badges. On GitHub Pages, every project of the same account shares that address; a real deployment should have its own.
- **The phone's browser remembers which passkey goes with the badge.** If that is cleared (Safari may do so after a week without a visit), the badge needs a recovery.
- The phone keeps a throwaway Testnet account in the browser's storage to pay network fees. It has no say over the badge.
- **In the unit tests, a stand-in contract plays each person's key**: it always approves, so the tests check Lanyard's own rules, not signatures. The Testnet runs use real ed25519 and passkey signatures through the whole account → badge → key chain.
- At most 16 members per account. Amounts are in the token's smallest unit, and the demo uses XLM through its Stellar Asset Contract.
- Testnet only and **unaudited**. Don't hold real funds with it.

## License

MIT, see [LICENSE](LICENSE).
