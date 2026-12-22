//! Every test builds the real CAP-71 auth entries a wallet would send
//! (`SOROBAN_CREDENTIALS_ADDRESS_WITH_DELEGATES`: account -> badge -> key) and
//! runs them through the host in enforcing mode. Nothing here uses
//! `mock_all_auths` for the calls under test. Badges run as the compiled
//! release WASM (`deployments/wasm/lanyard_badge.wasm`, the bytes the demo
//! deploys), so build it first: `stellar contract build && npm run wasm`.
//!
//! The org in these tests:
//! - admin account: Alice, Bob, Carol; 2 of 3 for everything. It is the `org`
//!   of every badge and every account (its own included), so it alone can
//!   recover or revoke a badge and change who is on an account.
//! - every badge has a one-day recovery notice period (`DELAY`).
//! - ops account:     Bob, Dave;   1 badge up to 100/day of `xlm`, else 2.
//! - payroll account: Alice, Dave; 1 badge up to 100/day of `xlm`, else 2.
extern crate std;

use crate::{AccountError, Policy, TeamAccount, TeamAccountClient};
use soroban_sdk::{
    auth::{Context, CustomAccountInterface},
    contract, contracterror, contractimpl,
    crypto::Hash,
    testutils::{storage::Instance as _, Address as _, Events, Ledger},
    token::{StellarAssetClient, TokenClient},
    vec,
    xdr::{
        ContractEventBody, InvokeContractArgs, ScAddress, ScError, ScVal,
        SorobanAddressCredentials, SorobanAddressCredentialsWithDelegates,
        SorobanAuthorizationEntry, SorobanAuthorizedFunction, SorobanAuthorizedInvocation,
        SorobanCredentials, SorobanDelegateSignature, StringM, VecM,
    },
    Address, BytesN, Env, Event, IntoVal, String, Symbol, TryFromVal, Val, Vec,
};
use std::cell::Cell;

mod badge {
    soroban_sdk::contractimport!(file = "../../deployments/wasm/lanyard_badge.wasm");
}
use badge::Client as BadgeClient;

/// `BadgeError` codes from contracts/badge.
mod badge_error {
    pub const REVOKED: u32 = 101;
    pub const WRONG_KEY: u32 = 103;
    pub const RECOVERY_PENDING: u32 = 105;
}
use badge::BadgeError;

/// Every badge's recovery notice period in these tests: one day.
const DELAY: u64 = 86_400;

/// Stands in for a person's key (a G account or a passkey wallet on Testnet)
/// and approves whatever it is asked. The tests are about *which* key each
/// badge and account accepts; real ed25519 signatures run in the Testnet demo.
#[contract]
pub struct TestKey;

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq, PartialOrd, Ord)]
#[repr(u32)]
pub enum TestKeyError {
    Unused = 900,
}

#[contractimpl]
impl CustomAccountInterface for TestKey {
    type Signature = ();
    type Error = TestKeyError;
    fn __check_auth(
        _env: Env,
        _payload: Hash<32>,
        _sig: (),
        _ctx: Vec<Context>,
    ) -> Result<(), TestKeyError> {
        Ok(())
    }
}

/// A contract that passes itself off as a badge of any org: it answers `info`
/// like one, and approves everything without asking any key.
#[contract]
pub struct Lookalike;

#[contractimpl]
impl Lookalike {
    pub fn __constructor(env: Env, org: Address, key: Address) {
        env.storage().instance().set(&0u32, &(org, key));
    }
    pub fn info(env: Env) -> crate::BadgeInfo {
        let (org, key) = env.storage().instance().get(&0u32).unwrap();
        crate::BadgeInfo {
            org,
            key,
            label: String::from_str(&env, "Dave (ops)"),
            revoked: false,
            key_version: 1,
        }
    }
}

#[contractimpl]
impl CustomAccountInterface for Lookalike {
    type Signature = ();
    type Error = TestKeyError;
    fn __check_auth(
        _env: Env,
        _payload: Hash<32>,
        _sig: (),
        _ctx: Vec<Context>,
    ) -> Result<(), TestKeyError> {
        Ok(())
    }
}

/// Any contract that asks a badge to approve more than a `cancel_recovery`.
#[contract]
pub struct Bundler;

#[contractimpl]
impl Bundler {
    pub fn cancel_and_more(env: Env, badge: Address, ready_at: u64) {
        badge.require_auth();
        BadgeClient::new(&env, &badge).cancel_recovery(&ready_at);
    }
}

#[derive(Clone)]
struct Person {
    badge: Address,
    key: Address,
}

struct Org {
    env: Env,
    xlm: Address,
    unlisted: Address,
    admin: Address,
    ops: Address,
    payroll: Address,
    alice: Person,
    bob: Person,
    carol: Person,
    dave: Person,
    vendor: Address,
    nonce: Cell<i64>,
}

const T0: u64 = 1_800_000_000; // a fixed UTC day for the daily-limit tests

fn setup() -> Org {
    let env = Env::default();
    env.ledger().set_timestamp(T0);

    let issuer = Address::generate(&env);
    let xlm = env
        .register_stellar_asset_contract_v2(issuer.clone())
        .address();
    let unlisted = env.register_stellar_asset_contract_v2(issuer).address();

    // Badges name the admin account as their org, and the admin account lists
    // badges: pick its address first, register it after the badges.
    let admin = Address::generate(&env);
    let person = |name: &str| {
        let key = env.register(TestKey, ());
        let badge = env.register(
            badge::WASM,
            (
                admin.clone(),
                key.clone(),
                String::from_str(&env, name),
                DELAY,
            ),
        );
        Person { badge, key }
    };
    let (alice, bob, carol, dave) = (
        person("Alice"),
        person("Bob"),
        person("Carol"),
        person("Dave"),
    );

    let code = env.deployer().upload_contract_wasm(badge::WASM);
    let no_limits: Vec<(Address, i128)> = Vec::new(&env);
    env.register_at(
        &admin,
        TeamAccount,
        (
            admin.clone(),
            code.clone(),
            vec![
                &env,
                alice.badge.clone(),
                bob.badge.clone(),
                carol.badge.clone(),
            ],
            2u32,
            2u32,
            no_limits,
        ),
    );
    let ops = env.register(
        TeamAccount,
        (
            admin.clone(),
            code.clone(),
            vec![&env, bob.badge.clone(), dave.badge.clone()],
            1u32,
            2u32,
            vec![&env, (xlm.clone(), 100i128)],
        ),
    );
    let payroll = env.register(
        TeamAccount,
        (
            admin.clone(),
            code,
            vec![&env, alice.badge.clone(), dave.badge.clone()],
            1u32,
            2u32,
            vec![&env, (xlm.clone(), 100i128)],
        ),
    );

    // Funding only. Every call under test runs with real auth entries.
    env.mock_all_auths();
    let x = StellarAssetClient::new(&env, &xlm);
    x.mint(&ops, &1_000);
    x.mint(&payroll, &1_000);
    StellarAssetClient::new(&env, &unlisted).mint(&ops, &1_000);

    Org {
        vendor: Address::generate(&env),
        env,
        xlm,
        unlisted,
        admin,
        ops,
        payroll,
        alice,
        bob,
        carol,
        dave,
        nonce: Cell::new(0),
    }
}

fn sc(a: &Address) -> ScAddress {
    a.into()
}

fn leaf(a: &Address) -> SorobanDelegateSignature {
    SorobanDelegateSignature {
        address: sc(a),
        signature: ScVal::Void,
        nested_delegates: VecM::default(),
    }
}

/// CAP-71 requires every delegate list in ascending address order.
fn sorted(mut v: std::vec::Vec<SorobanDelegateSignature>) -> VecM<SorobanDelegateSignature> {
    v.sort_by(|a, b| a.address.cmp(&b.address));
    v.try_into().unwrap()
}

impl Org {
    fn creds(&self, who: &Address) -> SorobanAddressCredentials {
        let n = self.nonce.get() + 1;
        self.nonce.set(n);
        SorobanAddressCredentials {
            address: sc(who),
            nonce: n,
            signature_expiration_ledger: self.env.ledger().sequence() + 100,
            signature: ScVal::Void,
        }
    }

    fn call(&self, contract: &Address, f: &str, args: Vec<Val>) -> SorobanAuthorizedInvocation {
        let args: std::vec::Vec<ScVal> = args
            .iter()
            .map(|v| ScVal::try_from_val(&self.env, &v).unwrap())
            .collect();
        SorobanAuthorizedInvocation {
            function: SorobanAuthorizedFunction::ContractFn(InvokeContractArgs {
                contract_address: sc(contract),
                function_name: StringM::try_from(f).unwrap().into(),
                args: args.try_into().unwrap(),
            }),
            sub_invocations: VecM::default(),
        }
    }

    /// Team account entry: account -> [badge -> key, ...]. Pairs are given
    /// explicitly so tests can attach a badge with the wrong key.
    fn team_entry(
        &self,
        account: &Address,
        pairs: &[(Address, Address)],
        inv: SorobanAuthorizedInvocation,
    ) -> SorobanAuthorizationEntry {
        let delegates = pairs
            .iter()
            .map(|(badge, key)| SorobanDelegateSignature {
                address: sc(badge),
                signature: ScVal::Void,
                nested_delegates: sorted(std::vec![leaf(key)]),
            })
            .collect();
        SorobanAuthorizationEntry {
            credentials: SorobanCredentials::AddressWithDelegates(
                SorobanAddressCredentialsWithDelegates {
                    address_credentials: self.creds(account),
                    delegates: sorted(delegates),
                },
            ),
            root_invocation: inv,
        }
    }

    fn signed_by(
        &self,
        account: &Address,
        people: &[&Person],
        inv: SorobanAuthorizedInvocation,
    ) -> SorobanAuthorizationEntry {
        let pairs: std::vec::Vec<_> = people
            .iter()
            .map(|p| (p.badge.clone(), p.key.clone()))
            .collect();
        self.team_entry(account, &pairs, inv)
    }

    /// The badge's own approval (for `rotate`): badge -> key.
    fn badge_entry(
        &self,
        badge: &Address,
        key: &Address,
        inv: SorobanAuthorizedInvocation,
    ) -> SorobanAuthorizationEntry {
        SorobanAuthorizationEntry {
            credentials: SorobanCredentials::AddressWithDelegates(
                SorobanAddressCredentialsWithDelegates {
                    address_credentials: self.creds(badge),
                    delegates: sorted(std::vec![leaf(key)]),
                },
            ),
            root_invocation: inv,
        }
    }

    /// A plain key's approval (the new key in rotate/recover).
    fn key_entry(
        &self,
        key: &Address,
        inv: SorobanAuthorizedInvocation,
    ) -> SorobanAuthorizationEntry {
        SorobanAuthorizationEntry {
            credentials: SorobanCredentials::Address(self.creds(key)),
            root_invocation: inv,
        }
    }

    fn pay_with(
        &self,
        account: &Address,
        pairs: &[(Address, Address)],
        token: &Address,
        amount: i128,
    ) -> bool {
        let args: Vec<Val> = (account.clone(), self.vendor.clone(), amount).into_val(&self.env);
        let inv = self.call(token, "transfer", args);
        self.env.set_auths(&[self.team_entry(account, pairs, inv)]);
        TokenClient::new(&self.env, token)
            .try_transfer(account, &self.vendor, &amount)
            .is_ok()
    }

    fn pay(&self, account: &Address, people: &[&Person], amount: i128) -> bool {
        let pairs: std::vec::Vec<_> = people
            .iter()
            .map(|p| (p.badge.clone(), p.key.clone()))
            .collect();
        self.pay_with(account, &pairs, &self.xlm, amount)
    }

    fn revoke(&self, badge: &Address, admins: &[&Person]) -> bool {
        let inv = self.call(badge, "revoke", Vec::new(&self.env));
        self.env
            .set_auths(&[self.signed_by(&self.admin, admins, inv)]);
        BadgeClient::new(&self.env, badge).try_revoke().is_ok()
    }

    /// The org starts moving `badge` to `new_key` (admins' quorum + new key).
    fn start_recovery(&self, badge: &Address, new_key: &Address, admins: &[&Person]) -> bool {
        let inv = self.call(
            badge,
            "start_recovery",
            (new_key.clone(),).into_val(&self.env),
        );
        self.env.set_auths(&[
            self.signed_by(&self.admin, admins, inv.clone()),
            self.key_entry(new_key, inv),
        ]);
        BadgeClient::new(&self.env, badge)
            .try_start_recovery(new_key)
            .is_ok()
    }

    fn wait(&self, secs: u64) {
        self.env.ledger().with_mut(|l| l.timestamp += secs);
    }

    /// Start a recovery, sit out the notice period, finish it.
    fn recover(&self, badge: &Address, new_key: &Address, admins: &[&Person]) -> bool {
        if !self.start_recovery(badge, new_key, admins) {
            return false;
        }
        self.wait(DELAY);
        BadgeClient::new(&self.env, badge)
            .try_finish_recovery()
            .is_ok()
    }

    /// The person objects to a recovery, signing with `signing_key`.
    fn cancel_recovery(&self, p: &Person, signing_key: &Address) -> bool {
        let badge = BadgeClient::new(&self.env, &p.badge);
        let ready_at = badge.pending_recovery().unwrap().ready_at;
        let inv = self.call(&p.badge, "cancel_recovery", (ready_at,).into_val(&self.env));
        self.env
            .set_auths(&[self.badge_entry(&p.badge, signing_key, inv)]);
        badge.try_cancel_recovery(&ready_at).is_ok()
    }

    /// The hash of the badge code every account here accepts.
    fn badge_code(&self) -> BytesN<32> {
        TeamAccountClient::new(&self.env, &self.ops).badge_wasm()
    }

    fn rotate(&self, p: &Person, signing_key: &Address, new_key: &Address) -> bool {
        let inv = self.call(&p.badge, "rotate", (new_key.clone(),).into_val(&self.env));
        self.env.set_auths(&[
            self.badge_entry(&p.badge, signing_key, inv.clone()),
            self.key_entry(new_key, inv),
        ]);
        BadgeClient::new(&self.env, &p.badge)
            .try_rotate(new_key)
            .is_ok()
    }

    fn new_key(&self) -> Address {
        self.env.register(TestKey, ())
    }

    /// A badge issued by `org` for `key` (a second badge, or another org's).
    fn new_badge(&self, org: &Address, key: &Address, name: &str) -> Address {
        self.env.register(
            badge::WASM,
            (
                org.clone(),
                key.clone(),
                String::from_str(&self.env, name),
                DELAY,
            ),
        )
    }

    /// Sets the admin approval (`admins`' badges) for one call on `contract`.
    fn by_admins(&self, contract: &Address, f: &str, args: Vec<Val>, admins: &[&Person]) {
        let inv = self.call(contract, f, args);
        self.env
            .set_auths(&[self.signed_by(&self.admin, admins, inv)]);
    }

    fn vendor_balance(&self) -> i128 {
        TokenClient::new(&self.env, &self.xlm).balance(&self.vendor)
    }

    fn diagnostics(&self) -> std::vec::Vec<soroban_sdk::xdr::ContractEvent> {
        self.env
            .host()
            .get_diagnostic_events()
            .unwrap()
            .0
            .into_iter()
            .map(|e| e.event)
            .collect()
    }

    /// Contract error codes in the diagnostic events of the last top-level
    /// call (the test host keeps only those), so a test can assert *why* the
    /// host refused it.
    fn refusals(&self) -> std::vec::Vec<u32> {
        let mut out = std::vec::Vec::new();
        for e in self.diagnostics() {
            let ContractEventBody::V0(body) = e.body;
            for t in body.topics.iter().chain(core::iter::once(&body.data)) {
                if let ScVal::Error(ScError::Contract(code)) = t {
                    out.push(*code);
                }
            }
        }
        out
    }

    fn refused_with(&self, code: u32) -> bool {
        self.refusals().contains(&code)
    }
}

// ---------------------------------------------------------------- spending

#[test]
fn one_badge_pays_within_the_daily_limit() {
    let o = setup();
    assert!(o.pay(&o.ops, &[&o.dave], 60));
    assert_eq!(o.vendor_balance(), 60);
    let ops = TeamAccountClient::new(&o.env, &o.ops);
    assert_eq!(ops.spent_today(&o.xlm), 60);
}

#[test]
fn over_the_daily_limit_needs_the_large_quorum() {
    let o = setup();
    assert!(!o.pay(&o.ops, &[&o.dave], 150));
    assert!(o.refused_with(AccountError::NotEnoughSigners as u32));
    assert_eq!(o.vendor_balance(), 0);

    assert!(o.pay(&o.ops, &[&o.dave, &o.bob], 150));
    assert_eq!(o.vendor_balance(), 150);

    // The large quorum's payment does not use up Dave's everyday allowance.
    let ops = TeamAccountClient::new(&o.env, &o.ops);
    assert_eq!(ops.spent_today(&o.xlm), 0);
    assert!(o.pay(&o.ops, &[&o.dave], 100));
    assert_eq!(ops.spent_today(&o.xlm), 100);
}

#[test]
fn every_approval_leaves_a_record_of_who_approved() {
    let o = setup();
    let approved = |o: &Org, everyday: bool, people: &[&Person]| {
        let mut badges: std::vec::Vec<Address> = people.iter().map(|p| p.badge.clone()).collect();
        badges.sort();
        let e = crate::Approved {
            everyday,
            badges: Vec::from_iter(&o.env, badges),
        };
        let all = o.env.events().all().filter_by_contract(&o.ops);
        assert_eq!(all, std::vec![e.to_xdr(&o.env, &o.ops)]);
    };
    assert!(o.pay(&o.ops, &[&o.dave], 40));
    approved(&o, true, &[&o.dave]);
    assert!(o.pay(&o.ops, &[&o.dave, &o.bob], 150));
    approved(&o, false, &[&o.dave, &o.bob]);
}

#[test]
fn daily_limit_adds_up_and_resets_the_next_day() {
    let o = setup();
    assert!(o.pay(&o.ops, &[&o.dave], 60));
    // 60 + 60 > 100: splitting a payment does not get around the limit.
    assert!(!o.pay(&o.ops, &[&o.dave], 60));
    assert!(o.refused_with(AccountError::NotEnoughSigners as u32));

    o.env.ledger().set_timestamp(T0 + 86_400);
    assert!(o.pay(&o.ops, &[&o.dave], 60));
    assert_eq!(o.vendor_balance(), 120);
}

#[test]
fn a_token_without_a_limit_always_needs_the_large_quorum() {
    let o = setup();
    let dave = [(o.dave.badge.clone(), o.dave.key.clone())];
    assert!(!o.pay_with(&o.ops, &dave, &o.unlisted, 1));
    assert!(o.refused_with(AccountError::NotEnoughSigners as u32));

    let both = [
        (o.dave.badge.clone(), o.dave.key.clone()),
        (o.bob.badge.clone(), o.bob.key.clone()),
    ];
    assert!(o.pay_with(&o.ops, &both, &o.unlisted, 1));
}

#[test]
fn any_other_token_call_is_large_even_approve() {
    let o = setup();
    // An allowance would let a spender move money later without the quorum.
    let spender = Address::generate(&o.env);
    let args: Vec<Val> = (o.ops.clone(), spender.clone(), 1i128, 1000u32).into_val(&o.env);
    let inv = o.call(&o.xlm, "approve", args);
    o.env.set_auths(&[o.signed_by(&o.ops, &[&o.dave], inv)]);
    let token = TokenClient::new(&o.env, &o.xlm);
    assert!(token.try_approve(&o.ops, &spender, &1, &1000).is_err());
    assert!(o.refused_with(AccountError::NotEnoughSigners as u32));
}

// ---------------------------------------------------------------- who signs

#[test]
fn a_badge_that_is_not_a_member_is_refused() {
    let o = setup();
    // Carol is in the org, but not on the ops account.
    assert!(!o.pay(&o.ops, &[&o.carol], 10));
    assert!(o.refused_with(AccountError::NotAMember as u32));
}

#[test]
fn an_entry_with_no_badges_is_refused() {
    let o = setup();
    assert!(!o.pay_with(&o.ops, &[], &o.xlm, 10));
    assert!(o.refused_with(AccountError::NoSigners as u32));
}

#[test]
fn a_badge_with_someone_elses_key_is_refused() {
    let o = setup();
    // Dave's badge, signed by Bob's key.
    let pairs = [(o.dave.badge.clone(), o.bob.key.clone())];
    assert!(!o.pay_with(&o.ops, &pairs, &o.xlm, 10));
    assert!(o.refused_with(badge_error::WRONG_KEY));
    assert_eq!(o.vendor_balance(), 0);
}

// ---------------------------------------------------------------- revoke

#[test]
fn revoking_a_badge_stops_it_on_every_account_at_once() {
    let o = setup();
    assert!(o.pay(&o.ops, &[&o.dave], 10));
    assert!(o.pay(&o.payroll, &[&o.dave], 10));

    // One call on Dave's badge. Neither ops nor payroll is touched.
    assert!(o.revoke(&o.dave.badge, &[&o.alice, &o.bob]));
    assert!(BadgeClient::new(&o.env, &o.dave.badge).info().revoked);

    assert!(!o.pay(&o.ops, &[&o.dave], 10));
    assert!(o.refused_with(badge_error::REVOKED));
    assert!(!o.pay(&o.payroll, &[&o.dave], 10));
    assert!(o.refused_with(badge_error::REVOKED));

    // Everyone else is unaffected.
    assert!(o.pay(&o.ops, &[&o.bob], 10));
    assert!(o.pay(&o.payroll, &[&o.alice], 10));
    assert_eq!(o.vendor_balance(), 40);
}

#[test]
fn revoking_needs_the_admin_quorum() {
    let o = setup();
    // One admin is not enough (admin account is 2 of 3).
    assert!(!o.revoke(&o.dave.badge, &[&o.alice]));
    assert!(o.refused_with(AccountError::NotEnoughSigners as u32));
    // Dave cannot approve for the admin account.
    assert!(!o.revoke(&o.dave.badge, &[&o.dave, &o.alice]));
    assert!(o.refused_with(AccountError::NotAMember as u32));
    // With no auth entry at all, nothing happens.
    o.env.set_auths(&[]);
    assert!(BadgeClient::new(&o.env, &o.dave.badge)
        .try_revoke()
        .is_err());

    assert!(!BadgeClient::new(&o.env, &o.dave.badge).info().revoked);
    assert!(o.pay(&o.ops, &[&o.dave], 10));
}

#[test]
fn a_revoked_badge_cannot_be_rotated_recovered_or_revoked_again() {
    let o = setup();
    assert!(o.revoke(&o.dave.badge, &[&o.alice, &o.carol]));
    let k = o.new_key();
    assert!(!o.rotate(&o.dave, &o.dave.key, &k));
    assert!(!o.recover(&o.dave.badge, &k, &[&o.alice, &o.bob]));
    assert!(o.refused_with(badge_error::REVOKED));
    assert!(!o.revoke(&o.dave.badge, &[&o.alice, &o.bob]));
}

// ---------------------------------------------------------------- rotate / recover

#[test]
fn rotating_a_key_once_moves_it_on_every_account() {
    let o = setup();
    let new = o.new_key();
    assert!(o.rotate(&o.dave, &o.dave.key, &new));
    assert_eq!(
        BadgeClient::new(&o.env, &o.dave.badge).info().key_version,
        2
    );

    // The old key is dead on both accounts...
    assert!(!o.pay(&o.ops, &[&o.dave], 10));
    assert!(o.refused_with(badge_error::WRONG_KEY));
    assert!(!o.pay(&o.payroll, &[&o.dave], 10));

    // ...and the new key works on both, with no change to either account.
    let d = [(o.dave.badge.clone(), new.clone())];
    assert!(o.pay_with(&o.ops, &d, &o.xlm, 10));
    assert!(o.pay_with(&o.payroll, &d, &o.xlm, 10));
}

#[test]
fn rotate_needs_the_current_key_and_the_new_key() {
    let o = setup();
    let new = o.new_key();
    // Signed by someone else's key: refused by the badge.
    assert!(!o.rotate(&o.dave, &o.bob.key, &new));
    assert!(o.refused_with(badge_error::WRONG_KEY));

    // Without the new key's own approval: refused by the host.
    let inv = o.call(&o.dave.badge, "rotate", (new.clone(),).into_val(&o.env));
    o.env
        .set_auths(&[o.badge_entry(&o.dave.badge, &o.dave.key, inv)]);
    assert!(BadgeClient::new(&o.env, &o.dave.badge)
        .try_rotate(&new)
        .is_err());

    // Rotating to the same key is pointless and refused.
    assert!(!o.rotate(&o.dave, &o.dave.key, &o.dave.key));
    assert_eq!(
        BadgeClient::new(&o.env, &o.dave.badge).info().key_version,
        1
    );
}

#[test]
fn a_lost_key_is_recovered_by_the_admin_quorum() {
    let o = setup();
    let new = o.new_key();
    // Bob lost his phone. One admin alone cannot move his badge...
    assert!(!o.recover(&o.bob.badge, &new, &[&o.alice]));
    assert!(o.refused_with(AccountError::NotEnoughSigners as u32));
    // ...two can.
    assert!(o.recover(&o.bob.badge, &new, &[&o.alice, &o.carol]));

    // Bob's old key is dead on ops and on the admin account itself.
    assert!(!o.pay(&o.ops, &[&o.bob], 10));
    assert!(o.refused_with(badge_error::WRONG_KEY));
    assert!(!o.revoke(&o.dave.badge, &[&o.alice, &o.bob]));
    assert!(o.refused_with(badge_error::WRONG_KEY));

    // Bob's new key works on ops.
    assert!(o.pay_with(&o.ops, &[(o.bob.badge.clone(), new)], &o.xlm, 10));
}

// ---------------------------------------------------------------- admin

#[test]
fn only_the_org_changes_who_is_on_an_account() {
    let o = setup();
    let ops = TeamAccountClient::new(&o.env, &o.ops);
    let inv = o.call(
        &o.ops,
        "add_member",
        (o.carol.badge.clone(),).into_val(&o.env),
    );

    // The ops quorum spends money, but cannot change its own members.
    o.env
        .set_auths(&[o.signed_by(&o.ops, &[&o.dave, &o.bob], inv.clone())]);
    assert!(ops.try_add_member(&o.carol.badge).is_err());
    // One admin is not enough either.
    o.env
        .set_auths(&[o.signed_by(&o.admin, &[&o.alice], inv.clone())]);
    assert!(ops.try_add_member(&o.carol.badge).is_err());
    assert!(o.refused_with(AccountError::NotEnoughSigners as u32));

    o.env
        .set_auths(&[o.signed_by(&o.admin, &[&o.alice, &o.bob], inv)]);
    assert!(ops.try_add_member(&o.carol.badge).is_ok());
    assert_eq!(ops.members().len(), 3);
    assert!(o.pay(&o.ops, &[&o.carol], 10));
}

#[test]
fn after_a_revoke_the_org_replaces_the_member_and_the_account_works_again() {
    let o = setup();
    let payroll = TeamAccountClient::new(&o.env, &o.payroll);
    assert!(o.revoke(&o.dave.badge, &[&o.alice, &o.bob]));
    // Payroll (Alice, Dave; large = 2) can no longer reach its large quorum.
    assert!(!o.pay(&o.payroll, &[&o.alice, &o.dave], 150));

    let add = o.call(
        &o.payroll,
        "add_member",
        (o.carol.badge.clone(),).into_val(&o.env),
    );
    o.env
        .set_auths(&[o.signed_by(&o.admin, &[&o.alice, &o.carol], add)]);
    assert!(payroll.try_add_member(&o.carol.badge).is_ok());
    let rm = o.call(
        &o.payroll,
        "remove_member",
        (o.dave.badge.clone(),).into_val(&o.env),
    );
    o.env
        .set_auths(&[o.signed_by(&o.admin, &[&o.alice, &o.carol], rm)]);
    assert!(payroll.try_remove_member(&o.dave.badge).is_ok());

    assert!(o.pay(&o.payroll, &[&o.alice, &o.carol], 150));
    assert_eq!(o.vendor_balance(), 150);
}

#[test]
fn an_account_can_never_lock_itself_out() {
    let o = setup();
    let ops = TeamAccountClient::new(&o.env, &o.ops);
    // Removing Bob would leave 1 member under a 2-badge large quorum.
    let inv = o.call(
        &o.ops,
        "remove_member",
        (o.bob.badge.clone(),).into_val(&o.env),
    );
    o.env
        .set_auths(&[o.signed_by(&o.admin, &[&o.alice, &o.bob], inv)]);
    assert_eq!(
        ops.try_remove_member(&o.bob.badge),
        Err(Ok(AccountError::BadThresholds))
    );
    assert_eq!(ops.members().len(), 2);
}

#[test]
fn constructor_rejects_unusable_policies() {
    let o = setup();
    let env = &o.env;
    let (a, b) = (o.alice.badge.clone(), o.bob.badge.clone());
    let none: Vec<(Address, i128)> = Vec::new(env);
    let bad = |m: Vec<Address>, t: u32, l: u32, lim: Vec<(Address, i128)>| {
        std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            env.register(TeamAccount, (o.admin.clone(), o.badge_code(), m, t, l, lim));
        }))
        .is_err()
    };
    assert!(bad(vec![env, a.clone(), b.clone()], 0, 1, none.clone())); // zero threshold
    assert!(bad(vec![env, a.clone(), b.clone()], 2, 1, none.clone())); // threshold > large
    assert!(bad(vec![env, a.clone(), b.clone()], 1, 3, none.clone())); // large > members
    assert!(bad(vec![env, a.clone(), a.clone()], 1, 1, none.clone())); // duplicate member
    assert!(bad(
        vec![env, a.clone()],
        1,
        1,
        vec![env, (o.xlm.clone(), -1i128)]
    )); // negative limit
    let stranger = o.new_badge(&Address::generate(env), &o.new_key(), "Mallory");
    assert!(bad(vec![env, a.clone(), stranger], 1, 1, none.clone())); // another org's badge
    let not_a_badge = Address::generate(env);
    assert!(bad(vec![env, a.clone(), not_a_badge], 1, 1, none.clone())); // not a badge at all

    // Two badges, but only one approval between them: 2-of-2 could never pass.
    let a2 = o.new_badge(&o.admin, &o.alice.key, "Alice (second role)");
    assert!(bad(vec![env, a.clone(), a2], 2, 2, none.clone())); // same key
    assert!(o.revoke(&o.dave.badge, &[&o.alice, &o.bob]));
    let dave = o.dave.badge.clone();
    assert!(bad(vec![env, a.clone(), dave], 2, 2, none.clone())); // one revoked

    let id = env.register(
        TeamAccount,
        (
            o.admin.clone(),
            o.badge_code(),
            vec![env, a, b],
            1u32,
            2u32,
            none,
        ),
    );
    let c = TeamAccountClient::new(env, &id);
    assert_eq!(
        c.policy(),
        Policy {
            threshold: 1,
            large_threshold: 2
        }
    );
}

// ---------------------------------------------------------------- people, not badges

#[test]
fn two_badges_with_one_key_count_as_one_person() {
    let o = setup();
    // The org issues Dave a second badge (say, for a second role) and lists it
    // on Ops. Dave now holds two member badges, but he is still one person.
    let dave2 = o.new_badge(&o.admin, &o.dave.key, "Dave (second role)");
    o.by_admins(
        &o.ops,
        "add_member",
        (dave2.clone(),).into_val(&o.env),
        &[&o.alice, &o.bob],
    );
    TeamAccountClient::new(&o.env, &o.ops).add_member(&dave2);

    let both = [
        (o.dave.badge.clone(), o.dave.key.clone()),
        (dave2, o.dave.key.clone()),
    ];
    assert!(!o.pay_with(&o.ops, &both, &o.xlm, 150));
    assert!(o.refused_with(AccountError::DuplicateKey as u32));
    assert_eq!(o.vendor_balance(), 0);
}

#[test]
fn moving_a_badge_onto_a_colleagues_key_does_not_double_their_vote() {
    let o = setup();
    // Bob and Dave collude: Bob rotates his badge onto Dave's key (Dave's key
    // co-signs, as rotate requires). Dave alone must still not make Ops' large
    // quorum.
    assert!(o.rotate(&o.bob, &o.bob.key, &o.dave.key));
    let both = [
        (o.bob.badge.clone(), o.dave.key.clone()),
        (o.dave.badge.clone(), o.dave.key.clone()),
    ];
    assert!(!o.pay_with(&o.ops, &both, &o.xlm, 150));
    assert!(o.refused_with(AccountError::DuplicateKey as u32));
}

#[test]
fn a_badge_behind_another_badge_has_no_vote() {
    let o = setup();
    // A badge that forwards to Bob's badge can't be listed...
    let echo = o.new_badge(&o.admin, &o.bob.badge, "Bob's echo");
    o.by_admins(
        &o.ops,
        "add_member",
        (echo.clone(),).into_val(&o.env),
        &[&o.alice, &o.bob],
    );
    assert!(TeamAccountClient::new(&o.env, &o.ops)
        .try_add_member(&echo)
        .is_err());
    assert!(o.refused_with(AccountError::KeyIsABadge as u32));

    // ...and a listed one that moves behind Bob's badge loses its vote. Dave
    // and Bob both agree to the move, as rotate requires.
    let inv = o.call(
        &o.dave.badge,
        "rotate",
        (o.bob.badge.clone(),).into_val(&o.env),
    );
    o.env.set_auths(&[
        o.badge_entry(&o.dave.badge, &o.dave.key, inv.clone()),
        o.badge_entry(&o.bob.badge, &o.bob.key, inv),
    ]);
    BadgeClient::new(&o.env, &o.dave.badge).rotate(&o.bob.badge);

    // Bob alone, once as himself and once through Dave's badge.
    let args = (o.ops.clone(), o.vendor.clone(), 150i128).into_val(&o.env);
    let bob = SorobanDelegateSignature {
        nested_delegates: sorted(std::vec![leaf(&o.bob.key)]),
        ..leaf(&o.bob.badge)
    };
    let via_dave = SorobanDelegateSignature {
        nested_delegates: sorted(std::vec![bob.clone()]),
        ..leaf(&o.dave.badge)
    };
    o.env.set_auths(&[SorobanAuthorizationEntry {
        credentials: SorobanCredentials::AddressWithDelegates(
            SorobanAddressCredentialsWithDelegates {
                address_credentials: o.creds(&o.ops),
                delegates: sorted(std::vec![bob, via_dave]),
            },
        ),
        root_invocation: o.call(&o.xlm, "transfer", args),
    }]);
    assert!(TokenClient::new(&o.env, &o.xlm)
        .try_transfer(&o.ops, &o.vendor, &150)
        .is_err());
    assert!(o.refused_with(AccountError::KeyIsABadge as u32));
    assert_eq!(o.vendor_balance(), 0);

    // Bob's own vote still counts.
    assert!(o.pay(&o.ops, &[&o.bob], 10));
}

#[test]
fn an_account_cannot_vouch_for_itself() {
    let o = setup();
    // A badge whose key is the account that lists it: the account would ask
    // the badge, the badge would ask the account, and nobody would sign.
    let loop_badge = o.new_badge(&o.admin, &o.ops, "Loop");
    o.by_admins(
        &o.ops,
        "add_member",
        (loop_badge.clone(),).into_val(&o.env),
        &[&o.alice, &o.bob],
    );
    TeamAccountClient::new(&o.env, &o.ops).add_member(&loop_badge);

    let looped = (loop_badge, o.ops.clone());
    assert!(!o.pay_with(&o.ops, core::slice::from_ref(&looped), &o.xlm, 10));
    // Nor does it help someone who does sign to reach the large quorum.
    let bob = (o.bob.badge.clone(), o.bob.key.clone());
    assert!(!o.pay_with(&o.ops, &[bob, looped], &o.xlm, 150));
    assert_eq!(o.vendor_balance(), 0);
}

#[test]
fn members_must_be_badges_of_this_org() {
    let o = setup();
    let ops = TeamAccountClient::new(&o.env, &o.ops);
    // A badge someone made with themselves as org: the org could never revoke it.
    let foreign = o.new_badge(&Address::generate(&o.env), &o.new_key(), "Mallory");
    o.by_admins(
        &o.ops,
        "add_member",
        (foreign.clone(),).into_val(&o.env),
        &[&o.alice, &o.bob],
    );
    assert_eq!(
        ops.try_add_member(&foreign),
        Err(Ok(AccountError::WrongOrg))
    );
    // A bare key is not a badge at all.
    let key = o.new_key();
    o.by_admins(
        &o.ops,
        "add_member",
        (key.clone(),).into_val(&o.env),
        &[&o.alice, &o.bob],
    );
    assert_eq!(ops.try_add_member(&key), Err(Ok(AccountError::NotABadge)));
    assert_eq!(ops.members().len(), 2);
}

#[test]
fn a_contract_posing_as_a_badge_is_never_a_member() {
    let o = setup();
    let ops = TeamAccountClient::new(&o.env, &o.ops);
    // It names the right org and a plausible key, and would approve anything.
    let fake = o.env.register(Lookalike, (o.admin.clone(), o.new_key()));
    o.by_admins(
        &o.ops,
        "add_member",
        (fake.clone(),).into_val(&o.env),
        &[&o.alice, &o.bob],
    );
    assert_eq!(ops.try_add_member(&fake), Err(Ok(AccountError::NotABadge)));

    // Even one that was already listed (its code swapped afterwards) has no
    // vote, and does not stop the org from removing it.
    o.env.as_contract(&o.ops, || {
        let mut m = crate::members(&o.env);
        m.push_back(fake.clone());
        o.env.storage().instance().set(&crate::DataKey::Members, &m);
    });
    assert!(!o.pay_with(&o.ops, &[(fake.clone(), o.new_key())], &o.xlm, 10));
    assert!(o.refused_with(AccountError::NotABadge as u32));
    o.by_admins(
        &o.ops,
        "remove_member",
        (fake.clone(),).into_val(&o.env),
        &[&o.alice, &o.bob],
    );
    ops.remove_member(&fake);
    assert_eq!(ops.members().len(), 2);
}

#[test]
fn a_broken_badge_cannot_block_the_org() {
    let o = setup();
    let ops = TeamAccountClient::new(&o.env, &o.ops);
    let broken = o.new_badge(&o.admin, &o.new_key(), "Eve");
    let admins = [&o.alice, &o.bob];
    let arg: Vec<Val> = (broken.clone(),).into_val(&o.env);
    o.by_admins(&o.ops, "add_member", arg.clone(), &admins);
    ops.add_member(&broken);
    // The right code, but its storage is gone: `info` traps.
    o.env.as_contract(&broken, || {
        let info = vec![&o.env, Symbol::new(&o.env, "Info")];
        assert!(o.env.storage().instance().has(&info));
        o.env.storage().instance().remove(&info);
    });
    assert!(BadgeClient::new(&o.env, &broken).try_info().is_err());

    let policy: Vec<Val> = (2u32, 2u32).into_val(&o.env);
    o.by_admins(&o.ops, "set_policy", policy, &admins);
    ops.set_policy(&2, &2);
    o.by_admins(&o.ops, "remove_member", arg, &admins);
    ops.remove_member(&broken);
    assert_eq!(ops.members().len(), 2);
}

#[test]
fn revoked_badges_do_not_count_toward_the_lock_out_check() {
    let o = setup();
    let admin = TeamAccountClient::new(&o.env, &o.admin);
    // Carol is revoked: the admin account lists 3 badges, but only 2 work.
    assert!(o.revoke(&o.carol.badge, &[&o.alice, &o.bob]));

    // Raising the quorum to 3 would need Carol: refused.
    o.by_admins(
        &o.admin,
        "set_policy",
        (2u32, 3u32).into_val(&o.env),
        &[&o.alice, &o.bob],
    );
    assert_eq!(
        admin.try_set_policy(&2, &3),
        Err(Ok(AccountError::BadThresholds))
    );
    // Removing Bob would leave Alice and a dead badge for a 2-badge quorum: refused.
    o.by_admins(
        &o.admin,
        "remove_member",
        (o.bob.badge.clone(),).into_val(&o.env),
        &[&o.alice, &o.bob],
    );
    assert_eq!(
        admin.try_remove_member(&o.bob.badge),
        Err(Ok(AccountError::BadThresholds))
    );

    // The right order works: add Dave first, then clear Carol's dead badge.
    o.by_admins(
        &o.admin,
        "add_member",
        (o.dave.badge.clone(),).into_val(&o.env),
        &[&o.alice, &o.bob],
    );
    admin.add_member(&o.dave.badge);
    o.by_admins(
        &o.admin,
        "remove_member",
        (o.carol.badge.clone(),).into_val(&o.env),
        &[&o.alice, &o.dave],
    );
    admin.remove_member(&o.carol.badge);
    assert_eq!(admin.members().len(), 3);
}

#[test]
fn the_org_sets_daily_limits_and_policy() {
    let o = setup();
    let ops = TeamAccountClient::new(&o.env, &o.ops);
    let xlm = o.xlm.clone();

    // Ops' own members cannot raise their limit.
    let inv = o.call(
        &o.ops,
        "set_daily_limit",
        (xlm.clone(), Some(500i128)).into_val(&o.env),
    );
    o.env
        .set_auths(&[o.signed_by(&o.ops, &[&o.bob, &o.dave], inv)]);
    assert!(ops.try_set_daily_limit(&xlm, &Some(500)).is_err());

    o.by_admins(
        &o.ops,
        "set_daily_limit",
        (xlm.clone(), Some(-1i128)).into_val(&o.env),
        &[&o.alice, &o.bob],
    );
    assert_eq!(
        ops.try_set_daily_limit(&xlm, &Some(-1)),
        Err(Ok(AccountError::BadLimit))
    );

    // The admins raise it to 200: Dave alone can now pay 150.
    o.by_admins(
        &o.ops,
        "set_daily_limit",
        (xlm.clone(), Some(200i128)).into_val(&o.env),
        &[&o.alice, &o.bob],
    );
    ops.set_daily_limit(&xlm, &Some(200));
    assert!(o.pay(&o.ops, &[&o.dave], 150));

    // Removing the limit makes every XLM payment large.
    o.by_admins(
        &o.ops,
        "set_daily_limit",
        (xlm.clone(), None::<i128>).into_val(&o.env),
        &[&o.alice, &o.bob],
    );
    ops.set_daily_limit(&xlm, &None);
    assert!(!o.pay(&o.ops, &[&o.dave], 1));
    assert!(o.refused_with(AccountError::NotEnoughSigners as u32));

    // And the admins can make Ops 2-of-2 for everything.
    o.by_admins(
        &o.ops,
        "set_policy",
        (2u32, 2u32).into_val(&o.env),
        &[&o.alice, &o.bob],
    );
    ops.set_policy(&2, &2);
    assert_eq!(
        ops.policy(),
        Policy {
            threshold: 2,
            large_threshold: 2
        }
    );
}

#[test]
fn an_admin_cannot_approve_changes_to_their_own_badge() {
    let o = setup();
    // The host never re-enters a contract that is already running, so while
    // Carol's badge is being revoked it cannot also vote. The other admins can.
    assert!(!o.revoke(&o.carol.badge, &[&o.alice, &o.carol]));
    assert!(o.revoke(&o.carol.badge, &[&o.alice, &o.bob]));
}

// ---------------------------------------------------------------- recovery notice period

#[test]
fn a_recovery_waits_out_the_notice_period() {
    let o = setup();
    let new = o.new_key();
    let bob = BadgeClient::new(&o.env, &o.bob.badge);
    assert!(o.start_recovery(&o.bob.badge, &new, &[&o.alice, &o.carol]));
    assert_eq!(bob.pending_recovery().unwrap().ready_at, T0 + DELAY);

    // A minute short of the notice period: too early, for anyone.
    o.wait(DELAY - 60);
    assert_eq!(bob.try_finish_recovery(), Err(Ok(BadgeError::TooEarly)));
    o.wait(60);
    assert_eq!(bob.finish_recovery(), 2);
    assert_eq!(bob.info().key, new);
    assert_eq!(bob.pending_recovery(), None);
}

#[test]
fn a_badge_is_paused_while_its_recovery_runs() {
    let o = setup();
    // Bob's phone is stolen. As soon as the admins start the recovery, the
    // thief's key stops working everywhere, a day before the key changes.
    assert!(o.start_recovery(&o.bob.badge, &o.new_key(), &[&o.alice, &o.carol]));
    assert!(!o.pay(&o.ops, &[&o.bob], 10));
    assert!(o.refused_with(badge_error::RECOVERY_PENDING));
    // Nor can the thief rotate the badge to a key of their own.
    let thief = o.new_key();
    assert!(!o.rotate(&o.bob, &o.bob.key, &thief));
    assert!(o.refused_with(badge_error::RECOVERY_PENDING));
    // A second recovery can't be stacked on the first.
    assert!(!o.start_recovery(&o.bob.badge, &thief, &[&o.alice, &o.carol]));
}

#[test]
fn the_person_can_refuse_a_takeover() {
    let o = setup();
    let carol = BadgeClient::new(&o.env, &o.carol.badge);
    // Alice and Bob try to move Carol's badge to a key they control.
    let theirs = o.new_key();
    assert!(o.start_recovery(&o.carol.badge, &theirs, &[&o.alice, &o.bob]));
    // Carol sees the RecoveryStarted event and objects with her current key.
    assert!(o.cancel_recovery(&o.carol, &o.carol.key));
    assert_eq!(carol.pending_recovery(), None);
    o.wait(DELAY);
    assert_eq!(carol.try_finish_recovery(), Err(Ok(BadgeError::NoRecovery)));
    assert_eq!(carol.info().key, o.carol.key);
    // Carol's badge works again at once: she and Alice revoke Dave.
    let inv = o.call(&o.dave.badge, "revoke", Vec::new(&o.env));
    o.env
        .set_auths(&[o.signed_by(&o.admin, &[&o.alice, &o.carol], inv)]);
    assert!(BadgeClient::new(&o.env, &o.dave.badge).try_revoke().is_ok());
}

#[test]
fn only_the_current_key_can_refuse_a_recovery() {
    let o = setup();
    assert!(o.start_recovery(&o.carol.badge, &o.new_key(), &[&o.alice, &o.bob]));
    let stranger = o.new_key();
    assert!(!o.cancel_recovery(&o.carol, &stranger));
    assert!(o.refused_with(badge_error::WRONG_KEY));
}

#[test]
fn revoking_drops_a_recovery_under_way() {
    let o = setup();
    let dave = BadgeClient::new(&o.env, &o.dave.badge);
    assert!(o.start_recovery(&o.dave.badge, &o.new_key(), &[&o.alice, &o.bob]));
    assert!(o.revoke(&o.dave.badge, &[&o.alice, &o.bob]));
    assert_eq!(dave.pending_recovery(), None);
    o.wait(DELAY);
    assert_eq!(dave.try_finish_recovery(), Err(Ok(BadgeError::Revoked)));
}

#[test]
fn a_badge_refuses_a_notice_period_over_30_days() {
    let o = setup();
    let r = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        o.env.register(
            badge::WASM,
            (
                o.admin.clone(),
                o.new_key(),
                String::from_str(&o.env, "Eve"),
                30 * 86_400 + 1u64,
            ),
        );
    }));
    assert!(r.is_err());
}

#[test]
fn a_recovery_needs_the_new_keys_signature() {
    let o = setup();
    let new = o.new_key();
    // Both admins sign, the new key does not: nobody can point a badge at a
    // key that was never shown to work.
    o.by_admins(
        &o.bob.badge,
        "start_recovery",
        (new.clone(),).into_val(&o.env),
        &[&o.alice, &o.carol],
    );
    let bob = BadgeClient::new(&o.env, &o.bob.badge);
    assert!(bob.try_start_recovery(&new).is_err());
    assert_eq!(bob.pending_recovery(), None);
}

#[test]
fn a_refusal_only_works_on_the_recovery_it_names() {
    let o = setup();
    let carol = BadgeClient::new(&o.env, &o.carol.badge);
    let admins = [&o.alice, &o.bob];
    assert!(o.start_recovery(&o.carol.badge, &o.new_key(), &admins));
    let first = carol.pending_recovery().unwrap().ready_at;
    // Carol signs a refusal that never reaches the network, then another one
    // that does.
    let refuse_first = o.call(&o.carol.badge, "cancel_recovery", (first,).into_val(&o.env));
    let unused = o.badge_entry(&o.carol.badge, &o.carol.key, refuse_first);
    assert!(o.cancel_recovery(&o.carol, &o.carol.key));

    // Later Carol does lose the phone. The old signature can't stop that.
    o.wait(60);
    assert!(o.start_recovery(&o.carol.badge, &o.new_key(), &admins));
    let second = carol.pending_recovery().unwrap().ready_at;
    o.env.set_auths(core::slice::from_ref(&unused));
    assert_eq!(
        carol.try_cancel_recovery(&first),
        Err(Ok(BadgeError::NoRecovery))
    );
    o.env.set_auths(&[unused]);
    assert!(carol.try_cancel_recovery(&second).is_err());
    assert!(carol.pending_recovery().is_some());
}

#[test]
fn a_paused_badge_approves_a_refusal_and_nothing_with_it() {
    let o = setup();
    assert!(o.start_recovery(&o.carol.badge, &o.new_key(), &[&o.alice, &o.bob]));
    let carol = BadgeClient::new(&o.env, &o.carol.badge);
    let ready_at = carol.pending_recovery().unwrap().ready_at;

    // One signed entry that covers another contract's call *and* the refusal.
    let bundler = o.env.register(Bundler, ());
    let mut inv = o.call(
        &bundler,
        "cancel_and_more",
        (o.carol.badge.clone(), ready_at).into_val(&o.env),
    );
    inv.sub_invocations = std::vec![o.call(
        &o.carol.badge,
        "cancel_recovery",
        (ready_at,).into_val(&o.env)
    )]
    .try_into()
    .unwrap();
    o.env
        .set_auths(&[o.badge_entry(&o.carol.badge, &o.carol.key, inv)]);
    assert!(BundlerClient::new(&o.env, &bundler)
        .try_cancel_and_more(&o.carol.badge, &ready_at)
        .is_err());
    assert!(o.refused_with(badge_error::RECOVERY_PENDING));
    assert!(carol.pending_recovery().is_some());
}

#[test]
fn a_stolen_key_can_refuse_a_recovery_but_not_a_revoke() {
    let o = setup();
    // The contract can't tell a thief with Bob's key from Bob, so a thief can
    // refuse the recovery and end the pause...
    assert!(o.start_recovery(&o.bob.badge, &o.new_key(), &[&o.alice, &o.carol]));
    assert!(o.cancel_recovery(&o.bob, &o.bob.key));
    assert!(o.pay(&o.ops, &[&o.bob], 10));
    // ...which is why a stolen key means revoke. That one is final.
    assert!(o.revoke(&o.bob.badge, &[&o.alice, &o.carol]));
    assert!(!o.pay(&o.ops, &[&o.bob], 10));
    assert!(o.refused_with(badge_error::REVOKED));
}

#[test]
fn recoveries_are_announced_so_the_person_can_object() {
    let o = setup();
    let new = o.new_key();
    let badge = &o.carol.badge;
    let ready_at = T0 + DELAY;
    assert!(o.start_recovery(badge, &new, &[&o.alice, &o.bob]));
    let started = badge::RecoveryStarted {
        badge: badge.clone(),
        new_key: new.clone(),
        ready_at,
    };
    assert_eq!(
        o.env.events().all().filter_by_contract(badge),
        std::vec![started.to_xdr(&o.env, badge)]
    );
    assert!(o.cancel_recovery(&o.carol, &o.carol.key));
    let cancelled = badge::RecoveryCancelled {
        badge: badge.clone(),
        new_key: new,
    };
    assert_eq!(
        o.env.events().all().filter_by_contract(badge),
        std::vec![cancelled.to_xdr(&o.env, badge)]
    );
}

// ---------------------------------------------------------------- staying alive

#[test]
fn using_an_account_keeps_it_and_its_badges_from_expiring() {
    let o = setup();
    let ttl = |c: &Address| {
        o.env
            .as_contract(c, || o.env.storage().instance().get_ttl())
    };
    // The stand-in key is not under test: keep it alive by hand.
    o.env.as_contract(&o.dave.key, || {
        o.env.storage().instance().extend_ttl(100_000, 100_000)
    });
    let (ops, dave) = (ttl(&o.ops), ttl(&o.dave.badge));
    o.env.ledger().with_mut(|l| l.sequence_number += 20_000);
    assert_eq!(
        (ttl(&o.ops), ttl(&o.dave.badge)),
        (ops - 20_000, dave - 20_000)
    );
    assert!(o.pay(&o.ops, &[&o.dave], 10));
    assert_eq!((ttl(&o.ops), ttl(&o.dave.badge)), (ops, dave));
}
