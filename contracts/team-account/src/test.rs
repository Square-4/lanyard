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
//! - ops account:     Bob, Dave;   1 badge up to 100/day of `xlm`, else 2.
//! - payroll account: Alice, Dave; 1 badge up to 100/day of `xlm`, else 2.
extern crate std;

use crate::{AccountError, Policy, TeamAccount, TeamAccountClient};
use soroban_sdk::{
    auth::{Context, CustomAccountInterface},
    contract, contracterror, contractimpl,
    crypto::Hash,
    testutils::{Address as _, Ledger},
    token::{StellarAssetClient, TokenClient},
    vec,
    xdr::{
        ContractEventBody, InvokeContractArgs, ScAddress, ScError, ScVal,
        SorobanAddressCredentials, SorobanAddressCredentialsWithDelegates,
        SorobanAuthorizationEntry, SorobanAuthorizedFunction, SorobanAuthorizedInvocation,
        SorobanCredentials, SorobanDelegateSignature, StringM, VecM,
    },
    Address, Env, IntoVal, String, TryFromVal, Val, Vec,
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
}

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
            (admin.clone(), key.clone(), String::from_str(&env, name)),
        );
        Person { badge, key }
    };
    let (alice, bob, carol, dave) = (
        person("Alice"),
        person("Bob"),
        person("Carol"),
        person("Dave"),
    );

    let no_limits: Vec<(Address, i128)> = Vec::new(&env);
    env.register_at(
        &admin,
        TeamAccount,
        (
            admin.clone(),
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

    fn recover(&self, badge: &Address, new_key: &Address, admins: &[&Person]) -> bool {
        let inv = self.call(badge, "recover", (new_key.clone(),).into_val(&self.env));
        self.env.set_auths(&[
            self.signed_by(&self.admin, admins, inv.clone()),
            self.key_entry(new_key, inv),
        ]);
        BadgeClient::new(&self.env, badge)
            .try_recover(new_key)
            .is_ok()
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
    let env = Env::default();
    let a = Address::generate(&env);
    let b = Address::generate(&env);
    let none: Vec<(Address, i128)> = Vec::new(&env);
    let bad = |m: Vec<Address>, t: u32, l: u32, lim: Vec<(Address, i128)>| {
        let id = Address::generate(&env);
        std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            env.register_at(&id, TeamAccount, (a.clone(), m, t, l, lim));
        }))
        .is_err()
    };
    assert!(bad(vec![&env, a.clone(), b.clone()], 0, 1, none.clone())); // zero threshold
    assert!(bad(vec![&env, a.clone(), b.clone()], 2, 1, none.clone())); // threshold > large
    assert!(bad(vec![&env, a.clone(), b.clone()], 1, 3, none.clone())); // large > members
    assert!(bad(vec![&env, a.clone(), a.clone()], 1, 1, none.clone())); // duplicate member
    assert!(bad(
        vec![&env, a.clone()],
        1,
        1,
        vec![&env, (b.clone(), -1i128)]
    )); // negative limit

    let id = Address::generate(&env);
    env.register_at(
        &id,
        TeamAccount,
        (a.clone(), vec![&env, a, b], 1u32, 2u32, none),
    );
    let c = TeamAccountClient::new(&env, &id);
    assert_eq!(
        c.policy(),
        Policy {
            threshold: 1,
            large_threshold: 2
        }
    );
}
