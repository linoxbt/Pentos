//! Cross-language check: the Rust payload builders and k256 signatures must
//! match packages/shared (TypeScript, @noble/secp256k1) byte for byte.

use cosmwasm_std::testing::MockApi;
use cosmwasm_std::Api;
use k256::ecdsa::SigningKey;
use serde_json::Value;

use pentos::sig::{
    bind_payload, did_hash, is_low_s, leaf_hash, pay_payload, register_payload, request_payload,
    sha256, sha256_hex, verify,
};

const GOLDEN: &str = include_str!("../../../packages/shared/test/golden.json");

fn s<'a>(v: &'a Value, k: &str) -> &'a str {
    v[k].as_str().unwrap_or_else(|| panic!("missing string {k}"))
}

fn n(v: &Value, k: &str) -> u64 {
    v[k].as_u64().unwrap_or_else(|| panic!("missing number {k}"))
}

#[test]
fn golden_vectors_match_typescript() {
    let g: Value = serde_json::from_str(GOLDEN).unwrap();
    let api = MockApi::default();

    assert_eq!(did_hash(s(&g["did"], "did")), s(&g["did"], "did_hash"));

    for v in g["leaf"].as_array().unwrap() {
        assert_eq!(leaf_hash(s(v, "did_hash"), n(v, "units")), s(v, "leaf"));
    }
    for v in g["body"].as_array().unwrap() {
        assert_eq!(sha256_hex(s(v, "body").as_bytes()), s(v, "sha256"));
    }

    let signed = g["signed"].as_array().unwrap();
    assert_eq!(signed.len(), 3);
    for v in signed {
        let f = &v["fields"];
        let payload = match s(v, "kind") {
            "bind" => bind_payload(s(f, "chain_id"), s(f, "contract"), s(f, "owner"), s(f, "did_hash"), n(f, "expiry")),
            "pay" => pay_payload(
                s(f, "chain_id"),
                s(f, "contract"),
                s(f, "agent_pubkey"),
                s(f, "to"),
                s(f, "amount"),
                n(f, "nonce"),
                n(f, "expiry"),
            ),
            "req" => request_payload(
                s(f, "service_id"),
                s(f, "method"),
                s(f, "path_and_query"),
                s(f, "body_sha256"),
                n(f, "ts"),
                s(f, "nonce_hex"),
            ),
            other => panic!("unknown kind {other}"),
        };
        assert_eq!(payload, s(v, "payload"), "payload mismatch for {}", s(v, "kind"));
        assert_eq!(sha256_hex(payload.as_bytes()), s(v, "sha256"));

        // Same key -> same pubkey and the same RFC 6979 signature as noble.
        let sk_bytes: [u8; 32] = hex::decode(s(v, "private_key")).unwrap().try_into().unwrap();
        let sk = SigningKey::from_bytes(&sk_bytes.into()).unwrap();
        let pubkey = sk.verifying_key().to_encoded_point(true).as_bytes().to_vec();
        assert_eq!(hex::encode(&pubkey), s(v, "pubkey"));
        let (sig, _) = sk.sign_prehash_recoverable(&sha256(payload.as_bytes())).unwrap();
        let sig = sig.normalize_s().unwrap_or(sig);
        assert_eq!(hex::encode(sig.to_bytes()), s(v, "sig"), "signature mismatch for {}", s(v, "kind"));

        // And the contract's verifier accepts the TS signature.
        verify(&api, &payload, s(v, "sig"), &pubkey).unwrap();
        assert!(api
            .secp256k1_verify(&sha256(payload.as_bytes()), &hex::decode(s(v, "sig")).unwrap(), &pubkey)
            .unwrap());
    }
}

#[test]
fn golden_register_vector_matches_typescript() {
    let g: Value = serde_json::from_str(GOLDEN).unwrap();
    let api = MockApi::default();
    let vectors = g["register"].as_array().expect("register vectors");
    assert_eq!(vectors.len(), 1);
    for v in vectors {
        assert_eq!(s(v, "kind"), "reg");
        let f = &v["fields"];
        let payload = register_payload(s(f, "chain_id"), s(f, "contract"), s(f, "owner"), s(f, "agent_pubkey"));
        assert_eq!(payload, s(v, "payload"));
        assert_eq!(sha256_hex(payload.as_bytes()), s(v, "sha256"));

        let sk_bytes: [u8; 32] = hex::decode(s(v, "private_key")).unwrap().try_into().unwrap();
        let sk = SigningKey::from_bytes(&sk_bytes.into()).unwrap();
        let pubkey = sk.verifying_key().to_encoded_point(true).as_bytes().to_vec();
        assert_eq!(hex::encode(&pubkey), s(v, "pubkey"));
        assert_eq!(s(f, "agent_pubkey"), s(v, "pubkey"), "the agent signs its own registration");
        let (sig, _) = sk.sign_prehash_recoverable(&sha256(payload.as_bytes())).unwrap();
        let sig = sig.normalize_s().unwrap_or(sig);
        assert_eq!(hex::encode(sig.to_bytes()), s(v, "sig"));
        verify(&api, &payload, s(v, "sig"), &pubkey).unwrap();
    }
}

#[test]
fn golden_signatures_are_low_s_and_their_high_s_twins_are_rejected() {
    let g: Value = serde_json::from_str(GOLDEN).unwrap();
    let api = MockApi::default();
    let all = g["signed"].as_array().unwrap().iter().chain(g["register"].as_array().unwrap().iter());
    for v in all {
        let sig = hex::decode(s(v, "sig")).unwrap();
        assert!(is_low_s(&sig), "{} sig is high-S", s(v, "kind"));
        let low = k256::ecdsa::Signature::from_slice(&sig).unwrap();
        let (r, s_scalar) = low.split_scalars();
        let high = k256::ecdsa::Signature::from_scalars(r.to_bytes(), (-*s_scalar).to_bytes()).unwrap();
        assert!(!is_low_s(&high.to_bytes()));
        let pubkey = hex::decode(s(v, "pubkey")).unwrap();
        // the host verifier alone accepts it (cosmwasm-crypto normalises S) ...
        assert!(api
            .secp256k1_verify(&sha256(s(v, "payload").as_bytes()), &high.to_bytes(), &pubkey)
            .unwrap());
        // ... the contract does not
        assert_eq!(
            verify(&api, s(v, "payload"), &hex::encode(high.to_bytes()), &pubkey).unwrap_err(),
            pentos::ContractError::InvalidSignature
        );
    }
}
