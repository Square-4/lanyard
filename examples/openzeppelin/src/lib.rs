#![no_std]

//! OpenZeppelin's smart account with nothing added: the library does all the
//! work, and it knows nothing about Lanyard. `npm run demo:openzeppelin` gives
//! it a badge as its only signer, then changes and revokes the person's key
//! without touching this account.

use soroban_sdk::{
    auth::{Context, CustomAccountInterface},
    contract, contractimpl,
    crypto::Hash,
    Address, BytesN, Env, Map, String, Val, Vec,
};
use stellar_accounts::smart_account::{
    add_context_rule, do_check_auth, AuthDigestPreimage, AuthPayload, ContextRule, ContextRuleType,
    Signer, SmartAccount, SmartAccountError,
};

#[contract]
pub struct Account;

#[contractimpl]
impl Account {
    /// One rule for everything: all of `signers` have to approve.
    pub fn __constructor(env: Env, signers: Vec<Address>) {
        let mut delegated = Vec::new(&env);
        for signer in signers {
            delegated.push_back(Signer::Delegated(signer));
        }
        add_context_rule(
            &env,
            &ContextRuleType::Default,
            &String::from_str(&env, "everything"),
            None,
            &delegated,
            &Map::new(&env),
        );
    }
}

#[contractimpl]
impl CustomAccountInterface for Account {
    type Signature = AuthPayload;
    type Error = SmartAccountError;

    fn __check_auth(
        env: Env,
        signature_payload: Hash<32>,
        signatures: AuthPayload,
        auth_contexts: Vec<Context>,
    ) -> Result<(), SmartAccountError> {
        do_check_auth(&env, &signature_payload, &signatures, &auth_contexts)
    }
}

#[contractimpl(contracttrait)]
impl SmartAccount for Account {}
