#![no_std]

//! Lanyard team account: a Soroban account that holds a team's funds.
//!
//! It stores no keys. It lists member *badges*, and approves a call only when
//! enough of the badges attached to the auth entry approve it too (CAP-71
//! delegated auth, Protocol 27). Each badge forwards to its person's current
//! key, so rotating, recovering or revoking a person happens once, on the
//! badge, and every team account that lists the badge follows immediately.
//!
//! Two kinds of authority, kept apart:
//! - Spending: this account's own member badges, enforced in `__check_auth`.
//!   `threshold` badges approve everyday payments (`transfer` on a token that
//!   has a daily limit, while today's total stays within it).
//!   `large_threshold` badges approve everything else: over-limit payments,
//!   tokens with no limit, any other token call (`approve`, `burn`, ...) and
//!   contract creation.
//! - People and policy: the `org` (normally the org's admin team account,
//!   itself a quorum of badges) adds and removes members and sets the
//!   policy and limits, the same way it rotates and revokes badges. So a
//!   revoked member never leaves an account stuck: the org replaces them.

use soroban_sdk::{
    auth::{Context, CustomAccountInterface},
    contract, contracterror, contractevent, contractimpl, contracttype,
    crypto::Hash,
    symbol_short, Address, Env, Map, TryFromVal, Vec,
};

#[cfg(test)]
mod test;

pub const MAX_MEMBERS: u32 = 16;
const DAY_SECS: u64 = 86_400;
const TTL_THRESHOLD: u32 = 17_280;
const TTL_EXTEND_TO: u32 = 518_400;

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq, PartialOrd, Ord)]
#[repr(u32)]
pub enum AccountError {
    /// The auth entry attached no badges.
    NoSigners = 1,
    /// A badge that is not a member of this account was attached.
    NotAMember = 2,
    /// Fewer member badges than the policy needs for these calls.
    NotEnoughSigners = 3,
    /// Thresholds must satisfy 1 <= threshold <= large_threshold <= members.
    BadThresholds = 4,
    AlreadyMember = 5,
    TooManyMembers = 6,
    /// Daily limits must be zero or positive.
    BadLimit = 7,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Policy {
    pub threshold: u32,
    pub large_threshold: u32,
}

/// How much of a token's daily limit is used on `day` (unix days, UTC).
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct DaySpend {
    pub day: u64,
    pub spent: i128,
}

#[contracttype]
#[derive(Clone)]
enum DataKey {
    Org,
    Members,
    Policy,
    Limit(Address),
    Spent(Address),
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct MemberAdded {
    #[topic]
    pub badge: Address,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct MemberRemoved {
    #[topic]
    pub badge: Address,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct PolicyChanged {
    pub threshold: u32,
    pub large_threshold: u32,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct LimitChanged {
    #[topic]
    pub token: Address,
    /// None removes the limit: every payment in this token then needs the
    /// large quorum.
    pub daily_limit: Option<i128>,
}

#[contract]
pub struct TeamAccount;

#[contractimpl]
impl TeamAccount {
    pub fn __constructor(
        env: Env,
        org: Address,
        members: Vec<Address>,
        threshold: u32,
        large_threshold: u32,
        daily_limits: Vec<(Address, i128)>,
    ) -> Result<(), AccountError> {
        let mut unique = Vec::new(&env);
        for m in members.iter() {
            if unique.contains(&m) {
                return Err(AccountError::AlreadyMember);
            }
            unique.push_back(m);
        }
        if unique.len() > MAX_MEMBERS {
            return Err(AccountError::TooManyMembers);
        }
        check_policy(threshold, large_threshold, unique.len())?;
        let st = env.storage().instance();
        st.set(&DataKey::Org, &org);
        st.set(&DataKey::Members, &unique);
        st.set(
            &DataKey::Policy,
            &Policy {
                threshold,
                large_threshold,
            },
        );
        for (token, limit) in daily_limits.iter() {
            if limit < 0 {
                return Err(AccountError::BadLimit);
            }
            st.set(&DataKey::Limit(token), &limit);
        }
        bump(&env);
        Ok(())
    }

    // ----- reads -----

    pub fn org(env: Env) -> Address {
        org(&env)
    }

    pub fn members(env: Env) -> Vec<Address> {
        members(&env)
    }

    pub fn policy(env: Env) -> Policy {
        policy(&env)
    }

    pub fn daily_limit(env: Env, token: Address) -> Option<i128> {
        env.storage().instance().get(&DataKey::Limit(token))
    }

    /// Spent today (UTC) in `token` under the everyday quorum. Payments the
    /// large quorum approved are not counted.
    pub fn spent_today(env: Env, token: Address) -> i128 {
        let today = env.ledger().timestamp() / DAY_SECS;
        match env
            .storage()
            .persistent()
            .get::<_, DaySpend>(&DataKey::Spent(token))
        {
            Some(s) if s.day == today => s.spent,
            _ => 0,
        }
    }

    // ----- people and policy: the org only. For the admin account, whose org
    // is itself, `__check_auth` treats any call on itself as large -----

    pub fn add_member(env: Env, badge: Address) -> Result<(), AccountError> {
        org(&env).require_auth();
        let mut m = members(&env);
        if m.contains(&badge) {
            return Err(AccountError::AlreadyMember);
        }
        if m.len() >= MAX_MEMBERS {
            return Err(AccountError::TooManyMembers);
        }
        m.push_back(badge.clone());
        env.storage().instance().set(&DataKey::Members, &m);
        bump(&env);
        MemberAdded { badge }.publish(&env);
        Ok(())
    }

    pub fn remove_member(env: Env, badge: Address) -> Result<(), AccountError> {
        org(&env).require_auth();
        let mut m = members(&env);
        let Some(i) = m.first_index_of(&badge) else {
            return Err(AccountError::NotAMember);
        };
        m.remove(i);
        let p = policy(&env);
        // Never leave the account unable to reach its own quorum.
        check_policy(p.threshold, p.large_threshold, m.len())?;
        env.storage().instance().set(&DataKey::Members, &m);
        bump(&env);
        MemberRemoved { badge }.publish(&env);
        Ok(())
    }

    pub fn set_policy(env: Env, threshold: u32, large_threshold: u32) -> Result<(), AccountError> {
        org(&env).require_auth();
        check_policy(threshold, large_threshold, members(&env).len())?;
        env.storage().instance().set(
            &DataKey::Policy,
            &Policy {
                threshold,
                large_threshold,
            },
        );
        bump(&env);
        PolicyChanged {
            threshold,
            large_threshold,
        }
        .publish(&env);
        Ok(())
    }

    pub fn set_daily_limit(
        env: Env,
        token: Address,
        daily_limit: Option<i128>,
    ) -> Result<(), AccountError> {
        org(&env).require_auth();
        let st = env.storage().instance();
        match daily_limit {
            Some(l) if l < 0 => return Err(AccountError::BadLimit),
            Some(l) => st.set(&DataKey::Limit(token.clone()), &l),
            None => st.remove(&DataKey::Limit(token.clone())),
        }
        bump(&env);
        LimitChanged { token, daily_limit }.publish(&env);
        Ok(())
    }
}

#[contractimpl]
impl CustomAccountInterface for TeamAccount {
    /// The account verifies no signature itself: its member badges do.
    type Signature = ();
    type Error = AccountError;

    fn __check_auth(
        env: Env,
        _signature_payload: Hash<32>,
        _signature: (),
        auth_contexts: Vec<Context>,
    ) -> Result<(), AccountError> {
        // Badges attached to the entry. User input: every one must be a member.
        // The host already rejects duplicates, and each badge (and its key)
        // checks the same payload, so attached badges cannot be faked, only
        // left out.
        let attached = env.custom_account().get_delegated_signers();
        if attached.is_empty() {
            return Err(AccountError::NoSigners);
        }
        let m = members(&env);
        for b in attached.iter() {
            if !m.contains(&b) {
                return Err(AccountError::NotAMember);
            }
        }

        let p = policy(&env);
        let needed = if is_everyday(&env, &auth_contexts) {
            p.threshold
        } else {
            p.large_threshold
        };
        if attached.len() < needed {
            return Err(AccountError::NotEnoughSigners);
        }

        for b in attached.iter() {
            env.custom_account().delegate_auth(&b);
        }
        Ok(())
    }
}

/// True only if every call is a `transfer` that fits today's remaining
/// allowance. Only then is the spend recorded: the daily limit caps what
/// `threshold` badges can move without the large quorum, so a payment that
/// needs the large quorum does not use it up.
fn is_everyday(env: &Env, contexts: &Vec<Context>) -> bool {
    let me = env.current_contract_address();
    let today = env.ledger().timestamp() / DAY_SECS;
    let mut everyday = true;
    let mut totals: Map<Address, i128> = Map::new(env);

    for ctx in contexts.iter() {
        let Context::Contract(c) = ctx else {
            // Creating contracts is never an everyday action.
            everyday = false;
            continue;
        };
        if c.contract == me || c.fn_name != symbol_short!("transfer") || c.args.len() != 3 {
            everyday = false;
            continue;
        }
        let Ok(amount) = i128::try_from_val(env, &c.args.get_unchecked(2)) else {
            everyday = false;
            continue;
        };
        if amount < 0 {
            everyday = false;
            continue;
        }
        let prev = totals.get(c.contract.clone()).unwrap_or(0);
        totals.set(c.contract.clone(), prev.saturating_add(amount));
    }

    if !everyday {
        return false;
    }
    let mut updates: Vec<(Address, i128)> = Vec::new(env);
    for (token, amount) in totals.iter() {
        let before = match env
            .storage()
            .persistent()
            .get::<_, DaySpend>(&DataKey::Spent(token.clone()))
        {
            Some(s) if s.day == today => s.spent,
            _ => 0,
        };
        let after = before.saturating_add(amount);
        let limit: Option<i128> = env.storage().instance().get(&DataKey::Limit(token.clone()));
        if !matches!(limit, Some(l) if after <= l) {
            return false;
        }
        updates.push_back((token, after));
    }
    for (token, spent) in updates.iter() {
        let key = DataKey::Spent(token);
        env.storage()
            .persistent()
            .set(&key, &DaySpend { day: today, spent });
        env.storage()
            .persistent()
            .extend_ttl(&key, TTL_THRESHOLD, TTL_EXTEND_TO);
    }
    true
}

fn check_policy(threshold: u32, large_threshold: u32, members: u32) -> Result<(), AccountError> {
    if threshold == 0 || threshold > large_threshold || large_threshold > members {
        return Err(AccountError::BadThresholds);
    }
    Ok(())
}

fn org(env: &Env) -> Address {
    env.storage().instance().get(&DataKey::Org).unwrap()
}

fn members(env: &Env) -> Vec<Address> {
    env.storage().instance().get(&DataKey::Members).unwrap()
}

fn policy(env: &Env) -> Policy {
    env.storage().instance().get(&DataKey::Policy).unwrap()
}

fn bump(env: &Env) {
    env.storage()
        .instance()
        .extend_ttl(TTL_THRESHOLD, TTL_EXTEND_TO);
}
