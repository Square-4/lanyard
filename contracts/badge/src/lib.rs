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
//! - `recover` (the org, lost phone): one call, every team account follows.
//! - `revoke` (the org, offboarding): one call, the badge is dead everywhere.

use soroban_sdk::{
    auth::{Context, CustomAccountInterface},
    contract, contracterror, contractevent, contractimpl, contracttype,
    crypto::Hash,
    Address, Env, String, Vec,
};

/// About 30 days at 5 s per ledger. Every write and every approval pushes the
/// badge's TTL out this far, so a badge in use does not expire.
const TTL_THRESHOLD: u32 = 17_280;
const TTL_EXTEND_TO: u32 = 518_400;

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
    /// `rotate`/`recover` to the key the badge already uses.
    SameKey = 104,
}

#[contracttype]
#[derive(Clone)]
enum DataKey {
    Info,
}

/// Everything a badge stores, in one instance entry.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct BadgeInfo {
    /// Who may `recover` and `revoke` this badge: normally the org's admin
    /// team account (itself a quorum of badges).
    pub org: Address,
    /// The key this badge forwards approvals to right now.
    pub key: Address,
    /// Human label shown in tools, e.g. "Dave (ops)".
    pub label: String,
    pub revoked: bool,
    /// Starts at 1, +1 on every rotate/recover.
    pub key_version: u32,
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
pub struct BadgeRevoked {
    #[topic]
    pub badge: Address,
    pub last_key: Address,
}

#[contract]
pub struct Badge;

#[contractimpl]
impl Badge {
    pub fn __constructor(env: Env, org: Address, key: Address, label: String) {
        let info = BadgeInfo {
            org,
            key,
            label,
            revoked: false,
            key_version: 1,
        };
        write(&env, &info);
    }

    pub fn info(env: Env) -> BadgeInfo {
        read(&env)
    }

    /// The person moves to a new key. Signed by the current key (through this
    /// badge's own `__check_auth`) and by the new key, so nobody can point a
    /// badge at a key they don't hold.
    pub fn rotate(env: Env, new_key: Address) -> Result<u32, BadgeError> {
        let me = env.current_contract_address();
        me.require_auth();
        Self::set_key(&env, me, new_key, false)
    }

    /// The org moves the badge to a new key, for a person whose key is lost.
    /// Needs the org's approval (its own quorum) and the new key's signature.
    /// The badge being recovered cannot be one of the approvers (the host
    /// forbids re-entering it), so an admin's own badge is recovered by the
    /// other admins.
    pub fn recover(env: Env, new_key: Address) -> Result<u32, BadgeError> {
        let info = read(&env);
        info.org.require_auth();
        Self::set_key(&env, env.current_contract_address(), new_key, true)
    }

    /// The org kills the badge. Every team account that lists it stops
    /// accepting it from this ledger on, without any change to those accounts.
    /// There is no un-revoke: re-hire someone with a new badge. As with
    /// `recover`, the badge itself cannot be one of the approvers.
    pub fn revoke(env: Env) -> Result<(), BadgeError> {
        let mut info = read(&env);
        info.org.require_auth();
        if info.revoked {
            return Err(BadgeError::Revoked);
        }
        info.revoked = true;
        write(&env, &info);
        BadgeRevoked {
            badge: env.current_contract_address(),
            last_key: info.key,
        }
        .publish(&env);
        Ok(())
    }
}

impl Badge {
    fn set_key(env: &Env, me: Address, new_key: Address, by_org: bool) -> Result<u32, BadgeError> {
        let mut info = read(env);
        if info.revoked {
            return Err(BadgeError::Revoked);
        }
        if info.key == new_key {
            return Err(BadgeError::SameKey);
        }
        new_key.require_auth();
        let old_key = info.key.clone();
        info.key = new_key.clone();
        info.key_version += 1;
        write(env, &info);
        KeyChanged {
            badge: me,
            old_key,
            new_key,
            key_version: info.key_version,
            by_org,
        }
        .publish(env);
        Ok(info.key_version)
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
        _auth_contexts: Vec<Context>,
    ) -> Result<(), BadgeError> {
        let info = read(&env);
        if info.revoked {
            return Err(BadgeError::Revoked);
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
        env.storage()
            .instance()
            .extend_ttl(TTL_THRESHOLD, TTL_EXTEND_TO);
        Ok(())
    }
}

fn read(env: &Env) -> BadgeInfo {
    env.storage().instance().get(&DataKey::Info).unwrap()
}

fn write(env: &Env, info: &BadgeInfo) {
    env.storage().instance().set(&DataKey::Info, info);
    env.storage()
        .instance()
        .extend_ttl(TTL_THRESHOLD, TTL_EXTEND_TO);
}
