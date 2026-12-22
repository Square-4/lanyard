#![no_std]

//! Lanyard passkey: an account that is one passkey, so a badge can point at
//! the fingerprint, face or PIN on a person's own device instead of a Stellar
//! secret key.
//!
//! A passkey signs with the P-256 curve, in the WebAuthn format: not the
//! payload itself, but a small JSON document that contains it. `__check_auth`
//! checks that document and the signature. Nothing here can be changed after
//! deployment: a new device is a new passkey, and the badge moves to it.

use soroban_sdk::{
    auth::{Context, CustomAccountInterface},
    contract, contracterror, contractimpl, contracttype,
    crypto::Hash,
    symbol_short, Bytes, BytesN, Env, Symbol, Vec,
};

#[cfg(test)]
mod test;

const KEY: Symbol = symbol_short!("KEY");
/// About 30 days at 5 s per ledger, topped up at most once a day.
const TTL_EXTEND_TO: u32 = 518_400;
const TTL_THRESHOLD: u32 = TTL_EXTEND_TO - 17_280;

/// WebAuthn fixes the first bytes of the JSON: type, then challenge (spec
/// 5.8.1.1, "serialization"), so comparing them needs no JSON parser.
const CLIENT_DATA_START: &[u8; 36] = b"{\"type\":\"webauthn.get\",\"challenge\":\"";
/// Bits in the authenticator's flags byte: the person was there, and proved
/// it was them (fingerprint, face or device PIN).
const USER_PRESENT: u8 = 0x01;
const USER_VERIFIED: u8 = 0x04;

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq, PartialOrd, Ord)]
#[repr(u32)]
/// Codes start at 201 so they never collide with badge or account errors.
pub enum PasskeyError {
    /// The device did not check that it was its owner.
    NotVerified = 201,
    /// Signed for something else than this approval.
    WrongChallenge = 202,
    /// The authenticator data is too short to be real.
    BadAuthData = 203,
}

/// What a browser returns from `navigator.credentials.get()`, with the
/// signature as 64 raw bytes (r, then low s).
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct PasskeySignature {
    pub authenticator_data: Bytes,
    pub client_data_json: Bytes,
    pub signature: BytesN<64>,
}

#[contract]
pub struct Passkey;

#[contractimpl]
impl Passkey {
    /// `public_key`: the P-256 key, uncompressed (65 bytes, starting with 4).
    pub fn __constructor(env: Env, public_key: BytesN<65>) {
        env.storage().instance().set(&KEY, &public_key);
        bump(&env);
    }

    pub fn public_key(env: Env) -> BytesN<65> {
        env.storage().instance().get(&KEY).unwrap()
    }
}

#[contractimpl]
impl CustomAccountInterface for Passkey {
    type Signature = PasskeySignature;
    type Error = PasskeyError;

    fn __check_auth(
        env: Env,
        signature_payload: Hash<32>,
        signature: PasskeySignature,
        _auth_contexts: Vec<Context>,
    ) -> Result<(), PasskeyError> {
        // Authenticator data: 32 bytes site hash, 1 byte flags, 4 bytes counter.
        let auth_data = signature.authenticator_data;
        if auth_data.len() < 37 {
            return Err(PasskeyError::BadAuthData);
        }
        let needed = USER_PRESENT | USER_VERIFIED;
        if auth_data.get_unchecked(32) & needed != needed {
            return Err(PasskeyError::NotVerified);
        }

        // The document must be about this approval and no other.
        let client_data = signature.client_data_json;
        let mut start = Bytes::from_slice(&env, CLIENT_DATA_START);
        start.extend_from_slice(&base64url(&signature_payload.to_array()));
        start.push_back(b'"');
        if client_data.len() < start.len() || client_data.slice(..start.len()) != start {
            return Err(PasskeyError::WrongChallenge);
        }

        // Traps if the signature is wrong.
        let mut message = auth_data;
        message.append(&env.crypto().sha256(&client_data).into());
        env.crypto().secp256r1_verify(
            &Self::public_key(env.clone()),
            &env.crypto().sha256(&message),
            &signature.signature,
        );
        bump(&env);
        Ok(())
    }
}

/// Base64url without padding: 32 bytes become 43 characters.
fn base64url(bytes: &[u8; 32]) -> [u8; 43] {
    const ALPHABET: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
    let mut out = [0u8; 43];
    for (i, c) in out.iter_mut().enumerate() {
        // Character i holds bits 6i..6i+6; past the end they are zero.
        let bit = i * 6;
        let hi = bytes[bit / 8] as u16;
        let lo = *bytes.get(bit / 8 + 1).unwrap_or(&0) as u16;
        let window = (hi << 8 | lo) >> (10 - bit % 8);
        *c = ALPHABET[(window & 0x3f) as usize];
    }
    out
}

/// Only this contract's own entry, not the shared code: see the badge contract.
fn bump(env: &Env) {
    env.deployer().extend_ttl_for_contract_instance(
        env.current_contract_address(),
        TTL_THRESHOLD,
        TTL_EXTEND_TO,
    );
}
