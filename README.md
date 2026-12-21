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
- `__check_auth` requires every attached badge to be a member, and at least:
  - `threshold` badges for **everyday** calls: only `transfer` on a token that has a daily limit, while today's total (UTC day of the ledger time) stays within it;
  - `large_threshold` badges for **everything else**: over-limit payments, tokens without a limit, `approve` and every other call, calls on the account itself, and creating contracts.
- Members, policy and limits are changed only by the `org`, normally the admin team account, which is itself a quorum of badges. So when a member is revoked, the admins can replace them, and the account is never stuck.
- `remove_member` and `set_policy` refuse any change that would leave the account unable to reach its own quorum.

In the reference org, the admin account's address is computed before it is deployed. That way each badge can name it as its org, and the admin account names itself.

## Security model

Each claim is backed by a test in [`contracts/team-account/src/test.rs`](contracts/team-account/src/test.rs). The tests build real CAP-71 auth entries (account → badges → keys) and run them in the host's enforcing mode against the real badge WASM. Refusal tests check the exact contract error code, not just "it failed".

| Claim | Test |
|---|---|
| One badge can pay within the daily limit | `one_badge_pays_within_the_daily_limit` |
| Over the limit needs the large quorum; large payments don't use up the allowance | `over_the_daily_limit_needs_the_large_quorum` |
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
| An account can never lock itself out (`BadThresholds`) | `an_account_can_never_lock_itself_out` |
| The constructor rejects unusable policies, duplicates and negative limits | `constructor_rejects_unusable_policies` |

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
| badge | `2b3677660cbaac2943f26e7aa4dc1c73b7f68825c7b5ec1055b62d494a591188` |
| team account | `c21d07d6874727f32c576bd5c62c876d875eb58643a5479ec5908413ef116da6` |

**Contracts**

| Contract | ID |
|---|---|
| Badge: Alice (finance) | [`CB237G3G2FGPAQDCKKSX6PXLQMVYCUS777TYTGFNB6CFZAGZMH67BP2W`](https://stellar.expert/explorer/testnet/contract/CB237G3G2FGPAQDCKKSX6PXLQMVYCUS777TYTGFNB6CFZAGZMH67BP2W) |
| Badge: Bob (engineering) | [`CCVJOYCYR4RIHIY4GSWMJ2UCV7UCKCZL7XRULUCT3LD5BB2HIDBZSYTM`](https://stellar.expert/explorer/testnet/contract/CCVJOYCYR4RIHIY4GSWMJ2UCV7UCKCZL7XRULUCT3LD5BB2HIDBZSYTM) |
| Badge: Carol (CEO) | [`CDQHU7GZYJHUVLEHAAQVB552VR7RIENJLFP5COJOXMDDIWW4HQXYIPFA`](https://stellar.expert/explorer/testnet/contract/CDQHU7GZYJHUVLEHAAQVB552VR7RIENJLFP5COJOXMDDIWW4HQXYIPFA) |
| Badge: Dave (ops) | [`CAI4RFPMPSNOWY5YVQZQEHH2IBRABKU27HERDRJEJMRGQGTTTVIWZFOH`](https://stellar.expert/explorer/testnet/contract/CAI4RFPMPSNOWY5YVQZQEHH2IBRABKU27HERDRJEJMRGQGTTTVIWZFOH) |
| Admin account (org root, 2 of 3) | [`CA62PQQ4OFLUSPSCYF6IC47WXPH673C22SKZXX5RBGM4D7OHQGIYJZ2U`](https://stellar.expert/explorer/testnet/contract/CA62PQQ4OFLUSPSCYF6IC47WXPH673C22SKZXX5RBGM4D7OHQGIYJZ2U) |
| Ops account (1 up to 100 XLM/day, else 2) | [`CBIVR5XD4MPGC2GSFTXBFE5HULKWZ2KYDXGQ2IZMOYLK4XQ27WQLUBGL`](https://stellar.expert/explorer/testnet/contract/CBIVR5XD4MPGC2GSFTXBFE5HULKWZ2KYDXGQ2IZMOYLK4XQ27WQLUBGL) |
| Payroll account (1 up to 100 XLM/day, else 2) | [`CCHLMFDE7M4HIYHIC7JE5E6QBWJF3SIARQL5CBONMPIVGIP5KJFM3Z3I`](https://stellar.expert/explorer/testnet/contract/CCHLMFDE7M4HIYHIC7JE5E6QBWJF3SIARQL5CBONMPIVGIP5KJFM3Z3I) |

**Lifecycle.** Ten transactions, plus four refusals. A refusal means the Testnet RPC ran the account's and badges' checks and returned that contract error, so no transaction was sent.

| # | Step | Approved by | Result |
|---|---|---|---|
| 1 | Dave pays a 25 XLM bill from Ops on his own | Dave | [a467ad4adf…](https://stellar.expert/explorer/testnet/tx/a467ad4adff654764408c6309dc7cc4b3a663f41e77bac6c46f9c1fcf7f7c4ee) |
| 2 | Dave tries 150 XLM from Ops on his own (over the 100 XLM daily limit) | Dave | refused: `NotEnoughSigners` |
| 3 | Dave pays 20 XLM from Payroll with the same badge | Dave | [c383977831…](https://stellar.expert/explorer/testnet/tx/c383977831b8f6f5b06797ecca506d2b5bde61b5c228c8e88253bbb259566077) |
| 4 | Bob loses his phone: Alice and Carol move Bob's badge to his new key | Alice + Carol | [b0676432bb…](https://stellar.expert/explorer/testnet/tx/b0676432bb4394279ba41e2d5e4f939717188cc9438bef72da864b3ca55da7c3) |
| 5 | Bob's old key tries to pay from Ops | Bob (old key) | refused: `WrongKey` |
| 6 | Bob's new key pays 10 XLM from Ops, no change to Ops needed | Bob (new key) | [6a86500b8f…](https://stellar.expert/explorer/testnet/tx/6a86500b8ff12ddce5177744feb447ad2ac77fda19b385adc87601363cff727b) |
| 7 | Bob (new key) and Dave approve the 150 XLM payment from Ops together | Bob + Dave | [c6556dcbd1…](https://stellar.expert/explorer/testnet/tx/c6556dcbd1778ccd9c74d7489a5544711c68326b8be6aebad6077898397c78da) |
| 8 | Alice gets a new phone and rotates her own key | Alice | [3576cd8693…](https://stellar.expert/explorer/testnet/tx/3576cd8693717ff5195aedbca1094f059c718c2adffa6aadbe260e74da7306e7) |
| 9 | Dave leaves: Alice and Carol revoke Dave's badge in one transaction | Alice + Carol | [7edb00e4e9…](https://stellar.expert/explorer/testnet/tx/7edb00e4e97a43caf4b5083f10dd6b8f97ea0f9c9b38a175c8e8f39ecc6293c5) |
| 10 | Dave's key tries to pay from Ops | Dave | refused: `Revoked` |
| 11 | Dave's key tries to pay from Payroll | Dave | refused: `Revoked` |
| 12 | Admins put Carol on Payroll in place of Dave | Alice + Bob | [401cc359e5…](https://stellar.expert/explorer/testnet/tx/401cc359e5c69f68b98594572dad19cfb1aae799403f1a641a7783027aac265f) |
| 13 | Admins take Dave off Payroll | Alice + Bob | [2467cb130c…](https://stellar.expert/explorer/testnet/tx/2467cb130c76ad804f489c23bf3c3980426f8c9e3d7a652f50f13ff8b85617f3) |
| 14 | Alice and Carol pay a 150 XLM invoice from Payroll | Alice + Carol | [d1ebe283ae…](https://stellar.expert/explorer/testnet/tx/d1ebe283ae8b7586493daee5b4b0b2fb03b1abec9f9decd4c584a14e6b18ed0b) |

In steps 12 and 13, "Alice" is Alice's new key from step 8, and "Bob" is Bob's recovered key from step 4. No account was edited for either change.

<details>
<summary>Setup transactions</summary>

| Step | Transaction |
|---|---|
| Create people and vendor accounts | [1cebb8b6ab…](https://stellar.expert/explorer/testnet/tx/1cebb8b6ab90ac8c58e8038d434821fdfd2dee9e37d308aeeae937868bd13d9a) |
| Upload badge WASM | [a718894365…](https://stellar.expert/explorer/testnet/tx/a7188943651f5f424b607ed6ec6d2be6ec6c5f66dedfbd7c8749a82b52a9d535) |
| Upload team account WASM | [c3e3ed0983…](https://stellar.expert/explorer/testnet/tx/c3e3ed0983f81486679077a3e01c95f47f05dbcbd51a0ee5d94fb18aee3a696b) |
| Deploy Alice's badge | [70c9779257…](https://stellar.expert/explorer/testnet/tx/70c9779257eb95015c5e1c8ec5b7a8056538bdfa48d639533be077d69176f332) |
| Deploy Bob's badge | [269da06d22…](https://stellar.expert/explorer/testnet/tx/269da06d228c2debdf6191bee5f1304c7c54856dff0b1d81c3aac30996252731) |
| Deploy Carol's badge | [613f822eaf…](https://stellar.expert/explorer/testnet/tx/613f822eaf156e1ca40bbc488d93aa4d1f74f436aafd2e974ac44d2f090ce828) |
| Deploy Dave's badge | [919a2981a9…](https://stellar.expert/explorer/testnet/tx/919a2981a97d8751cf1e4f9442d7e65f5ac99aaa4efba36e20319e600a53bdaf) |
| Deploy admin account | [b4897fad66…](https://stellar.expert/explorer/testnet/tx/b4897fad669071cf9dc16b76691afe6c106af84b08a56d04079af8e4d3a5625b) |
| Deploy ops account | [20844c8d85…](https://stellar.expert/explorer/testnet/tx/20844c8d85ee626b724d79b1582b786045b195b57c5b145b6a4f7696277e2c19) |
| Deploy payroll account | [9827591ffa…](https://stellar.expert/explorer/testnet/tx/9827591ffac2e5f4fc161e00357f7555d0d900df554ac044ee110e6bab06b00b) |
| Fund ops (600 XLM) | [3585a91981…](https://stellar.expert/explorer/testnet/tx/3585a919811cc981a0ecfc51257e456c8cc3790c3048d1a60ebf89a20695bb71) |
| Fund payroll (400 XLM) | [2ff1b30075…](https://stellar.expert/explorer/testnet/tx/2ff1b30075d7186ab8a084019a8d59b6bb9fd30902e33812fcddd7b2b3cec9c5) |
| Extend TTLs to ~60 days | [bcea278d2f…](https://stellar.expert/explorer/testnet/tx/bcea278d2f47168a946b3a371e0c5fc29b1d981b9022496c153124d19244d612), [ca6d5fb1b4…](https://stellar.expert/explorer/testnet/tx/ca6d5fb1b44556bb0ac4aab588a1017f2d2a12af18c8e5f81016294f84308e2b) |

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
- **Only `transfer` counts as everyday spending**, and only on tokens the org gave a limit. Everything else needs the large quorum. That's deliberately strict, and it means `transfer_from` and contract calls that move tokens indirectly always need the large quorum.
- **A revoked badge stays listed** on accounts until the org removes it, though it's refused everywhere at once. Removing it may require adding a replacement first, because the account refuses to drop below its own quorum.
- **No wallet UI.** People sign through the CLI with plain Stellar keys. The web page only reads. A badge's key can be any contract account (for example a passkey wallet), but this repo only demonstrates G-account keys.
- **In the unit tests, a stand-in contract plays each person's key**: it always approves, so the tests check Lanyard's own rules, not signatures. The Testnet run uses real ed25519 signatures through the whole account → badge → key chain.
- At most 16 members per account. Amounts are in the token's smallest unit, and the demo uses XLM through its Stellar Asset Contract.
- Testnet only and **unaudited**. Don't hold real funds with it.

## License

MIT, see [LICENSE](LICENSE).
