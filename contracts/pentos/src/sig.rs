//! Canonical payloads (spec 8.5) and signature verification.
//!
//! These builders MUST match `packages/shared/src/payloads.ts` byte for byte.
//! `tests/golden.rs` checks both against `packages/shared/test/golden.json`.

use cosmwasm_std::Api;
use sha2::{Digest, Sha256};

use crate::error::ContractError;

pub const BIND_DOMAIN: &str = "pentos/bind/v1";
pub const PAY_DOMAIN: &str = "pentos/pay/v1";
pub const REQ_DOMAIN: &str = "pentos/req/v1";
pub const DID_DOMAIN: &str = "pentos/did/v1";
pub const LEAF_DOMAIN: &str = "pentos/leaf/v1";

pub fn sha256(data: &[u8]) -> [u8; 32] {
    Sha256::digest(data).into()
}

pub fn sha256_hex(data: &[u8]) -> String {
    hex::encode(sha256(data))
}

/// `pentos/bind/v1|{chain_id}|{contract_addr}|{owner_addr}|{did_hash}|{expiry_unix}`
pub fn bind_payload(
    chain_id: &str,
    contract_addr: &str,
    owner_addr: &str,
    did_hash: &str,
    expiry: u64,
) -> String {
    format!("{BIND_DOMAIN}|{chain_id}|{contract_addr}|{owner_addr}|{did_hash}|{expiry}")
}

/// `pentos/pay/v1|{chain_id}|{contract_addr}|{agent_pubkey_hex}|{to_addr}|{amount_umec}|{nonce}|{expiry_unix}`
#[allow(clippy::too_many_arguments)]
pub fn pay_payload(
    chain_id: &str,
    contract_addr: &str,
    agent_pubkey_hex: &str,
    to_addr: &str,
    amount_umec: &str,
    nonce: u64,
    expiry: u64,
) -> String {
    format!(
        "{PAY_DOMAIN}|{chain_id}|{contract_addr}|{agent_pubkey_hex}|{to_addr}|{amount_umec}|{nonce}|{expiry}"
    )
}

/// `pentos/req/v1|{service_id}|{METHOD}|{path_and_query}|{sha256(body)_hex}|{ts_unix}|{nonce_hex}`
/// Not used on-chain (the gateway verifies requests); kept here for golden vectors.
pub fn request_payload(
    service_id: &str,
    method: &str,
    path_and_query: &str,
    body_sha256_hex: &str,
    ts: u64,
    nonce_hex: &str,
) -> String {
    format!(
        "{REQ_DOMAIN}|{service_id}|{}|{path_and_query}|{body_sha256_hex}|{ts}|{nonce_hex}",
        method.to_ascii_uppercase()
    )
}

/// did_hash = sha256("pentos/did/v1|" + did) as lowercase hex
pub fn did_hash(did: &str) -> String {
    sha256_hex(format!("{DID_DOMAIN}|{did}").as_bytes())
}

/// leaf = sha256("pentos/leaf/v1|" + did_hash + "|" + units) as lowercase hex
pub fn leaf_hash(did_hash: &str, units: u64) -> String {
    sha256_hex(format!("{LEAF_DOMAIN}|{did_hash}|{units}").as_bytes())
}

/// Verify a 64-byte compact (r || s, low-S) secp256k1 signature, hex encoded,
/// over sha256(utf8(payload)).
pub fn verify(
    api: &dyn Api,
    payload: &str,
    sig_hex: &str,
    pubkey: &[u8],
) -> Result<(), ContractError> {
    if sig_hex.len() != 128 {
        return Err(ContractError::InvalidSignature);
    }
    let sig = hex::decode(sig_hex).map_err(|_| ContractError::InvalidSignature)?;
    let hash = sha256(payload.as_bytes());
    match api.secp256k1_verify(&hash, &sig, pubkey) {
        Ok(true) => Ok(()),
        _ => Err(ContractError::InvalidSignature),
    }
}
