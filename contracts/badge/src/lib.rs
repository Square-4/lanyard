#![no_std]

//! Lanyard badge: one contract per person.
//!
//! Team accounts never store a person's key. They list badges, and when a
//! payment needs approval they delegate to the badges that were attached
//! (CAP-71, Protocol 27). The badge then delegates once more, to whatever key
//! the person uses today: a G account, or any contract account such as a
//! passkey wallet.
//!
//! So the key lives in exactly one place:
//! - `rotate` (the person, new phone): one call, every team account follows.
//! - `start_recovery` + `finish_recovery` (the org, lost phone): the badge
//!   pauses at once, and moves to the new key after a notice period in which
//!   the person can veto it with `cancel_recovery`. Admins can stop a badge
//!   instantly, but they can't quietly take it over.
//! - `revoke` (the org, offboarding or a stolen key): one call, the badge is
//!   dead everywhere.
//!
//! Lost key: recover. Stolen key: revoke, and issue a new badge. Whoever holds
//! the current key can veto a recovery, and the contract can't tell the person
//! from a thief. A revoke has no veto.

use soroban_sdk::{
    auth::{Context, CustomAccountInterface},
    contract, contracterror, contractevent, contractimpl, contracttype,
    crypto::Hash,
    Address, Env, String, Symbol, Vec,
};

/// About 30 days at 5 s per ledger. Every write and every approval pushes the
/// badge's TTL back out this far (at most once a day), so a badge used at least
/// once a month does not expire. Only its own entry: the contract code is
/// shared by every badge, and its rent (26 XLM for 30 days on Testnet) should not land
/// on whoever happens to pay a bill that day.
const TTL_EXTEND_TO: u32 = 518_400;
const TTL_THRESHOLD: u32 = TTL_EXTEND_TO - 17_280;

/// The longest notice period a badge can have.
pub const MAX_RECOVERY_DELAY: u64 = 30 * 86_400;

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq, PartialOrd, Ord)]
#[repr(u32)]
/// Codes start at 101 so they never collide with team-account errors in logs.
pub enum BadgeError {
    /// The org revoked this badge. Nothing it signs is accepted any more.
    Revoked = 101,
    /// The auth entry attached no key under this badge.
    NoKey = 102,
    /// A key other than the badge's current key was attached.
    WrongKey = 103,
    /// `rotate`/`start_recovery` to the key the badge already uses.
    SameKey = 104,
    /// A recovery is under way: the badge approves nothing except
    /// `cancel_recovery` until it is finished or cancelled.
    RecoveryPending = 105,
    /// `finish_recovery` with no recovery under way, or `cancel_recovery` for
    /// a recovery that is not the one under way.
    NoRecovery = 106,
    /// `finish_recovery` before the notice period is over.
    TooEarly = 107,
    /// The notice period is longer than `MAX_RECOVERY_DELAY`.
    BadDelay = 108,
}

#[contracttype]
#[derive(Clone)]
enum DataKey {
    Info,
    Delay,
    Pending,
}

/// Everything a badge says about its person, in one instance entry.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct BadgeInfo {
    /// Who may recover and revoke this badge: normally the org's admin team
    /// account (itself a quorum of badges).
    pub org: Address,
    /// The key this badge forwards approvals to right now.
    pub key: Address,
    /// Human label shown in tools, e.g. "Dave (ops)".
    pub label: String,
    pub revoked: bool,
    /// Starts at 1, +1 on every key change.
    pub key_version: u32,
}

/// A recovery the org has started and nobody has finished or cancelled.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct PendingRecovery {
    pub new_key: Address,
    /// Ledger time (unix seconds) from which `finish_recovery` works.
    pub ready_at: u64,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct KeyChanged {
    #[topic]
    pub badge: Address,
    pub old_key: Address,
    pub new_key: Address,
    pub key_version: u32,
    /// true when the org recovered the badge, false when the person rotated.
    pub by_org: bool,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct RecoveryStarted {
    #[topic]
    pub badge: Address,
    pub new_key: Address,
    pub ready_at: u64,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct RecoveryCancelled {
    #[topic]
    pub badge: Address,
    pub new_key: Address,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct BadgeRevoked {
    #[topic]
    pub badge: Address,
    pub last_key: Address,
}

#[contract]
pub struct Badge;

#[contractimpl]
impl Badge {
    /// `recovery_delay`: seconds between the org starting a recovery and the
    /// key actually changing. A day or more for a real org, at most 30 days;
    /// 0 means no notice, so the person can't veto.
    pub fn __constructor(
        env: Env,
        org: Address,
        key: Address,
        label: String,
        recovery_delay: u64,
    ) -> Result<(), BadgeError> {
        if recovery_delay > MAX_RECOVERY_DELAY {
            return Err(BadgeError::BadDelay);
        }
        env.storage()
            .instance()
            .set(&DataKey::Delay, &recovery_delay);
        let info = BadgeInfo {
            org,
            key,
            label,
            revoked: false,
            key_version: 1,
        };
        write(&env, &info);
        Ok(())
    }

    pub fn info(env: Env) -> BadgeInfo {
        read(&env)
    }

    /// Notice period in seconds between `start_recovery` and the key change.
    pub fn recovery_delay(env: Env) -> u64 {
        env.storage().instance().get(&DataKey::Delay).unwrap()
    }

    /// The recovery under way, if any.
    pub fn pending_recovery(env: Env) -> Option<PendingRecovery> {
        pending(&env)
    }

    /// The person moves to a new key. Signed by the current key (through this
    /// badge's own `__check_auth`) and by the new key, so nobody can point a
    /// badge at a key they don't hold.
    pub fn rotate(env: Env, new_key: Address) -> Result<u32, BadgeError> {
        let me = env.current_contract_address();
        me.require_auth();
        if pending(&env).is_some() {
            return Err(BadgeError::RecoveryPending);
        }
        let mut info = live(&env)?;
        if info.key == new_key {
            return Err(BadgeError::SameKey);
        }
        new_key.require_auth();
        Ok(set_key(&env, &mut info, new_key, false))
    }

    /// The org starts moving the badge to a new key, for a person who lost
    /// theirs. Needs the org's approval (its own quorum) and the new key's
    /// signature. The badge approves nothing from this ledger on. The key
    /// changes only when `finish_recovery` runs after the notice period; until
    /// it runs, the current key can refuse with `cancel_recovery`, which also
    /// ends the pause. So if the key is in someone else's hands, `revoke`.
    ///
    /// The badge being recovered cannot be one of the approvers (the host
    /// forbids re-entering it), so an admin's own badge is recovered by the
    /// other admins.
    pub fn start_recovery(env: Env, new_key: Address) -> Result<u64, BadgeError> {
        let info = live(&env)?;
        info.org.require_auth();
        if pending(&env).is_some() {
            return Err(BadgeError::RecoveryPending);
        }
        if info.key == new_key {
            return Err(BadgeError::SameKey);
        }
        new_key.require_auth();
        let delay: u64 = env.storage().instance().get(&DataKey::Delay).unwrap();
        let ready_at = env.ledger().timestamp().saturating_add(delay);
        env.storage().instance().set(
            &DataKey::Pending,
            &PendingRecovery {
                new_key: new_key.clone(),
                ready_at,
            },
        );
        bump(&env);
        RecoveryStarted {
            badge: env.current_contract_address(),
            new_key,
            ready_at,
        }
        .publish(&env);
        Ok(ready_at)
    }

    /// After the notice period, anyone can complete the recovery: the badge
    /// moves to the new key and works again.
    pub fn finish_recovery(env: Env) -> Result<u32, BadgeError> {
        let mut info = live(&env)?;
        let Some(p) = pending(&env) else {
            return Err(BadgeError::NoRecovery);
        };
        if env.ledger().timestamp() < p.ready_at {
            return Err(BadgeError::TooEarly);
        }
        env.storage().instance().remove(&DataKey::Pending);
        Ok(set_key(&env, &mut info, p.new_key, true))
    }

    /// The person refuses a recovery they did not ask for, with their current
    /// key. This is the one thing a badge approves while a recovery is under
    /// way. `ready_at` (from `pending_recovery`) names the recovery, so a
    /// signature that was never used can't cancel a later one.
    pub fn cancel_recovery(env: Env, ready_at: u64) -> Result<(), BadgeError> {
        let me = env.current_contract_address();
        me.require_auth();
        live(&env)?;
        let Some(p) = pending(&env).filter(|p| p.ready_at == ready_at) else {
            return Err(BadgeError::NoRecovery);
        };
        env.storage().instance().remove(&DataKey::Pending);
        bump(&env);
        RecoveryCancelled {
            badge: me,
            new_key: p.new_key,
        }
        .publish(&env);
        Ok(())
    }

    /// The org kills the badge. Every team account that lists it stops
    /// accepting it from this ledger on, without any change to those accounts.
    /// There is no un-revoke: re-hire someone with a new badge. Any recovery
    /// under way is dropped. As with recovery, the badge itself cannot be one
    /// of the approvers.
    pub fn revoke(env: Env) -> Result<(), BadgeError> {
        let mut info = live(&env)?;
        info.org.require_auth();
        info.revoked = true;
        env.storage().instance().remove(&DataKey::Pending);
        write(&env, &info);
        BadgeRevoked {
            badge: env.current_contract_address(),
            last_key: info.key,
        }
        .publish(&env);
        Ok(())
    }
}

#[contractimpl]
impl CustomAccountInterface for Badge {
    /// The badge verifies no signature itself: its key does.
    type Signature = ();
    type Error = BadgeError;

    fn __check_auth(
        env: Env,
        _signature_payload: Hash<32>,
        _signature: (),
        auth_contexts: Vec<Context>,
    ) -> Result<(), BadgeError> {
        let info = live(&env)?;
        // During a recovery the badge is paused: it only lets its current key
        // object to the recovery.
        if pending(&env).is_some() && !only_cancel(&env, &auth_contexts) {
            return Err(BadgeError::RecoveryPending);
        }
        // The keys attached under this badge. User input: check it.
        let attached = env.custom_account().get_delegated_signers();
        if attached.is_empty() {
            return Err(BadgeError::NoKey);
        }
        // The host rejects duplicates, so this means "exactly the current key".
        for k in attached.iter() {
            if k != info.key {
                return Err(BadgeError::WrongKey);
            }
        }
        env.custom_account().delegate_auth(&info.key);
        bump(&env);
        Ok(())
    }
}

fn only_cancel(env: &Env, contexts: &Vec<Context>) -> bool {
    let me = env.current_contract_address();
    let cancel = Symbol::new(env, "cancel_recovery");
    contexts.iter().all(|ctx| match ctx {
        Context::Contract(c) => c.contract == me && c.fn_name == cancel,
        _ => false,
    })
}

fn set_key(env: &Env, info: &mut BadgeInfo, new_key: Address, by_org: bool) -> u32 {
    let old_key = info.key.clone();
    info.key = new_key.clone();
    info.key_version += 1;
    write(env, info);
    KeyChanged {
        badge: env.current_contract_address(),
        old_key,
        new_key,
        key_version: info.key_version,
        by_org,
    }
    .publish(env);
    info.key_version
}

fn pending(env: &Env) -> Option<PendingRecovery> {
    env.storage().instance().get(&DataKey::Pending)
}

fn read(env: &Env) -> BadgeInfo {
    env.storage().instance().get(&DataKey::Info).unwrap()
}

/// The badge's info, or `Revoked`.
fn live(env: &Env) -> Result<BadgeInfo, BadgeError> {
    let info = read(env);
    if info.revoked {
        return Err(BadgeError::Revoked);
    }
    Ok(info)
}

fn write(env: &Env, info: &BadgeInfo) {
    env.storage().instance().set(&DataKey::Info, info);
    bump(env);
}

fn bump(env: &Env) {
    env.deployer().extend_ttl_for_contract_instance(
        env.current_contract_address(),
        TTL_THRESHOLD,
        TTL_EXTEND_TO,
    );
}
