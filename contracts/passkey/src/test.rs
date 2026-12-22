//! Signs with a real P-256 key in the WebAuthn format, the way a phone does.
extern crate std;

use crate::{base64url, Passkey, PasskeyError, PasskeySignature};
use p256::ecdsa::{signature::Signer, Signature, SigningKey};
use soroban_sdk::{testutils::BytesN as _, Address, Bytes, BytesN, Env, IntoVal, InvokeError, Vec};
use std::{format, string::String};

const PRESENT_AND_VERIFIED: u8 = 0x05;

struct Phone {
    env: Env,
    key: SigningKey,
    account: Address,
}

fn phone() -> Phone {
    let env = Env::default();
    let key = SigningKey::from_slice(&[7; 32]).unwrap();
    let point = key.verifying_key().to_encoded_point(false);
    let public_key: BytesN<65> = BytesN::from_array(&env, point.as_bytes().try_into().unwrap());
    let account = env.register(Passkey, (public_key,));
    Phone { env, key, account }
}

fn client_data(kind: &str, payload: &BytesN<32>) -> String {
    let challenge = base64url(&payload.to_array());
    let challenge = core::str::from_utf8(&challenge).unwrap();
    format!(
        "{{\"type\":\"{kind}\",\"challenge\":\"{challenge}\",\"origin\":\"https://square-4.github.io\"}}"
    )
}

impl Phone {
    fn sign(&self, auth_data: &[u8], client_data: &str) -> PasskeySignature {
        let env = &self.env;
        let json = Bytes::from_slice(env, client_data.as_bytes());
        let mut message = std::vec::Vec::from(auth_data);
        message.extend_from_slice(&env.crypto().sha256(&json).to_array());
        let signature: Signature = self.key.sign(&message);
        let signature = signature.normalize_s().unwrap_or(signature);
        PasskeySignature {
            authenticator_data: Bytes::from_slice(env, auth_data),
            client_data_json: json,
            signature: BytesN::from_array(env, &signature.to_bytes().into()),
        }
    }

    fn check(
        &self,
        payload: &BytesN<32>,
        signature: PasskeySignature,
    ) -> Result<(), Result<PasskeyError, InvokeError>> {
        self.env.try_invoke_contract_check_auth(
            &self.account,
            payload,
            signature.into_val(&self.env),
            &Vec::new(&self.env),
        )
    }
}

fn auth_data(flags: u8) -> [u8; 37] {
    let mut d = [9; 37];
    d[32] = flags;
    d
}

#[test]
fn a_passkey_approves_what_it_signed() {
    let p = phone();
    for _ in 0..8 {
        let payload = BytesN::random(&p.env);
        let s = p.sign(
            &auth_data(PRESENT_AND_VERIFIED),
            &client_data("webauthn.get", &payload),
        );
        assert_eq!(p.check(&payload, s), Ok(()));
    }
}

#[test]
fn a_signature_for_one_approval_does_not_work_for_another() {
    let p = phone();
    let (this, other) = (BytesN::random(&p.env), BytesN::random(&p.env));
    let s = p.sign(
        &auth_data(PRESENT_AND_VERIFIED),
        &client_data("webauthn.get", &other),
    );
    assert_eq!(p.check(&this, s), Err(Ok(PasskeyError::WrongChallenge)));
}

#[test]
fn the_device_must_have_checked_its_owner() {
    let p = phone();
    let payload = BytesN::random(&p.env);
    // Nobody there, only touched, only verified.
    for flags in [0x00, 0x01, 0x04] {
        let s = p.sign(&auth_data(flags), &client_data("webauthn.get", &payload));
        assert_eq!(p.check(&payload, s), Err(Ok(PasskeyError::NotVerified)));
    }
    let s = p.sign(&[9; 36], &client_data("webauthn.get", &payload));
    assert_eq!(p.check(&payload, s), Err(Ok(PasskeyError::BadAuthData)));
}

#[test]
fn registering_a_passkey_is_not_an_approval() {
    let p = phone();
    let payload = BytesN::random(&p.env);
    let s = p.sign(
        &auth_data(PRESENT_AND_VERIFIED),
        &client_data("webauthn.create", &payload),
    );
    assert_eq!(p.check(&payload, s), Err(Ok(PasskeyError::WrongChallenge)));
}

#[test]
fn another_passkey_or_a_changed_document_is_refused() {
    let mut p = phone();
    let payload = BytesN::random(&p.env);
    let json = client_data("webauthn.get", &payload);
    let good = p.sign(&auth_data(PRESENT_AND_VERIFIED), &json);

    let mut changed = good.clone();
    changed.client_data_json.push_back(b' ');
    assert!(matches!(p.check(&payload, changed), Err(Err(_))));

    p.key = SigningKey::from_slice(&[8; 32]).unwrap();
    let theirs = p.sign(&auth_data(PRESENT_AND_VERIFIED), &json);
    assert!(matches!(p.check(&payload, theirs), Err(Err(_))));

    assert_eq!(p.check(&payload, good), Ok(()));
}

#[test]
fn the_challenge_is_plain_base64url() {
    // Vectors from Python: base64.urlsafe_b64encode(x).rstrip(b"=")
    let up: [u8; 32] = core::array::from_fn(|i| i as u8);
    assert_eq!(
        &base64url(&up),
        b"AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8"
    );
    assert_eq!(
        &base64url(&[0xff; 32]),
        b"__________________________________________8"
    );
}

#[test]
fn it_only_ever_has_the_key_it_was_made_with() {
    let p = phone();
    let client = crate::PasskeyClient::new(&p.env, &p.account);
    let point = p.key.verifying_key().to_encoded_point(false);
    assert_eq!(client.public_key().to_array(), point.as_bytes());
}
