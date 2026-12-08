//! Spec 8.10 test matrix (T1..T12) plus extra coverage, against cw-multi-test.

use cosmwasm_std::testing::MockApi;
use cosmwasm_std::{coins, Addr, Binary, Coin, Empty, Uint128};
use cw_multi_test::{App, AppBuilder, Contract, ContractWrapper, Executor};
use k256::ecdsa::SigningKey;
use sha2::{Digest, Sha256};

use pentos::contract::{execute, instantiate, migrate, query};
use pentos::msg::{
    AgentView, ExecuteMsg, InstantiateMsg, NewAgent, PrincipalView, QueryMsg, ReputationView,
    SpendResponse,
};
use pentos::sig::{bind_payload, did_hash, pay_payload};
use pentos::state::Receipt;
use pentos::ContractError;

const DENOM: &str = "umec";
const DAY: u64 = 86_400;

// ---------------------------------------------------------------------------
// harness
// ---------------------------------------------------------------------------

fn pentos_contract() -> Box<dyn Contract<Empty>> {
    Box::new(ContractWrapper::new(execute, instantiate, query).with_migrate(migrate))
}

fn key(seed: u8) -> SigningKey {
    SigningKey::from_bytes(&[seed; 32].into()).unwrap()
}

fn pubkey_bytes(sk: &SigningKey) -> Vec<u8> {
    sk.verifying_key().to_encoded_point(true).as_bytes().to_vec()
}

fn pubkey_hex(sk: &SigningKey) -> String {
    hex::encode(pubkey_bytes(sk))
}

/// 64-byte compact low-S signature over sha256(payload), hex.
fn sign(sk: &SigningKey, payload: &str) -> String {
    let hash = Sha256::digest(payload.as_bytes());
    let (sig, _) = sk.sign_prehash_recoverable(&hash).unwrap();
    let sig = sig.normalize_s().unwrap_or(sig);
    hex::encode(sig.to_bytes())
}

/// Agent keys use seeds 100.. so they never collide with the attestor (1).
fn agent_key(i: usize) -> SigningKey {
    let mut bytes = [0u8; 32];
    bytes[0] = 0x42;
    bytes[30] = (i >> 8) as u8;
    bytes[31] = i as u8 + 1;
    SigningKey::from_bytes(&bytes.into()).unwrap()
}

struct Suite {
    app: App<cw_multi_test::BankKeeper, MockApi>,
    contract: Addr,
    attestor: SigningKey,
    admin: Addr,
    human: Addr,
    human2: Addr,
    operator: Addr,
    merchant: Addr,
    relayer: Addr,
}

impl Suite {
    fn new() -> Self {
        let api = MockApi::default().with_prefix("me");
        let admin = api.addr_make("admin");
        let human = api.addr_make("human");
        let human2 = api.addr_make("human2");
        let operator = api.addr_make("operator");
        let merchant = api.addr_make("merchant");
        let relayer = api.addr_make("relayer");
        let funded = [human.clone(), human2.clone()];
        let mut app = AppBuilder::default()
            .with_api(api)
            .build(|router, _api, storage| {
                for a in funded.iter() {
                    router
                        .bank
                        .init_balance(storage, a, coins(10_000_000, DENOM))
                        .unwrap();
                }
            });
        let code_id = app.store_code(pentos_contract());
        let attestor = key(1);
        let contract = app
            .instantiate_contract(
                code_id,
                admin.clone(),
                &InstantiateMsg {
                    admin: admin.to_string(),
                    attestor_pubkey: Binary::from(pubkey_bytes(&attestor)),
                    denom: DENOM.to_string(),
                    epoch_secs: 600,
                    bind_ttl_max_secs: 7 * DAY,
                    max_agents_per_principal: 100,
                },
                &[],
                "pentos",
                Some(admin.to_string()),
            )
            .unwrap();
        Suite {
            app,
            contract,
            attestor,
            admin,
            human,
            human2,
            operator,
            merchant,
            relayer,
        }
    }

    fn now(&self) -> u64 {
        self.app.block_info().time.seconds()
    }

    fn advance(&mut self, secs: u64) {
        self.app.update_block(|b| {
            b.time = b.time.plus_seconds(secs);
            b.height += secs / 5 + 1;
        });
    }

    fn chain_id(&self) -> String {
        self.app.block_info().chain_id
    }

    fn exec(&mut self, sender: &Addr, msg: &ExecuteMsg, funds: &[Coin]) -> Result<cw_multi_test::AppResponse, ContractError> {
        self.app
            .execute_contract(sender.clone(), self.contract.clone(), msg, funds)
            .map_err(|e| {
                e.downcast::<ContractError>()
                    .unwrap_or_else(|e| panic!("unexpected error type: {e:?}"))
            })
    }

    fn q<T: serde::de::DeserializeOwned>(&self, msg: &QueryMsg) -> T {
        self.app
            .wrap()
            .query_wasm_smart(self.contract.clone(), msg)
            .unwrap()
    }

    fn bind_msg_with(&self, signer: &SigningKey, owner: &Addr, did: &str, expiry: u64) -> ExecuteMsg {
        let dh = did_hash(did);
        let payload = bind_payload(&self.chain_id(), self.contract.as_str(), owner.as_str(), &dh, expiry);
        ExecuteMsg::BindPrincipal {
            did_hash: dh,
            expiry,
            attestor_sig: sign(signer, &payload),
        }
    }

    fn bind(&mut self, owner: &Addr, did: &str) {
        let msg = self.bind_msg_with(&self.attestor.clone(), owner, did, self.now() + 7 * DAY);
        self.exec(owner, &msg, &[]).unwrap();
    }

    fn new_agent(&self, i: usize, scopes: &[&str], cap: u128) -> NewAgent {
        NewAgent {
            agent_pubkey: pubkey_hex(&agent_key(i)),
            label: format!("swarm-{i:02}"),
            scopes: scopes.iter().map(|s| s.to_string()).collect(),
            daily_spend_cap: Uint128::new(cap),
            expiry: self.now() + 30 * DAY,
        }
    }

    fn register(&mut self, owner: &Addr, range: std::ops::Range<usize>, scopes: &[&str], cap: u128) {
        let agents = range.map(|i| self.new_agent(i, scopes, cap)).collect();
        self.exec(owner, &ExecuteMsg::RegisterAgents { agents }, &[]).unwrap();
    }

    fn pay_msg(&self, i: usize, to: &Addr, amount: u128, nonce: u64) -> ExecuteMsg {
        let sk = agent_key(i);
        let pk = pubkey_hex(&sk);
        let expiry = self.now() + 300;
        let payload = pay_payload(
            &self.chain_id(),
            self.contract.as_str(),
            &pk,
            to.as_str(),
            &amount.to_string(),
            nonce,
            expiry,
        );
        ExecuteMsg::PaySigned {
            agent_pubkey: pk,
            to: to.to_string(),
            amount: Uint128::new(amount),
            nonce,
            expiry,
            sig: sign(&sk, &payload),
        }
    }

    fn agent(&self, i: usize) -> AgentView {
        self.q(&QueryMsg::Agent {
            agent_pubkey: pubkey_hex(&agent_key(i)),
        })
    }

    fn principal(&self, owner: &Addr) -> Option<PrincipalView> {
        self.q(&QueryMsg::Principal {
            owner: owner.to_string(),
        })
    }

    fn reputation(&self, owner: &Addr) -> ReputationView {
        self.q(&QueryMsg::Reputation {
            owner: owner.to_string(),
        })
    }

    fn balance(&self, addr: &Addr) -> u128 {
        self.app.wrap().query_balance(addr, DENOM).unwrap().amount.u128()
    }

    fn verify_service(&mut self, id: &str) {
        let admin = self.admin.clone();
        self.exec(&admin, &ExecuteMsg::VerifyService { service_id: id.to_string(), verified: true }, &[])
            .unwrap();
    }

    fn report(&mut self, id: &str, agent: usize) -> cw_multi_test::AppResponse {
        let op = self.operator.clone();
        self.exec(
            &op,
            &ExecuteMsg::Report { service_id: id.to_string(), agent_pubkey: pubkey_hex(&agent_key(agent)), evidence_hash: "ef".repeat(32) },
            &[],
        )
        .unwrap()
    }

    fn register_service(&mut self, id: &str) {
        let op = self.operator.clone();
        self.exec(
            &op,
            &ExecuteMsg::RegisterService {
                service_id: id.to_string(),
                gateway_pubkey: pubkey_hex(&key(9)),
                policy_hash: "ab".repeat(32),
                url: "https://demo.pentos.xyz".to_string(),
            },
            &[],
        )
        .unwrap();
    }
}

fn has_event(res: &cw_multi_test::AppResponse, ty: &str) -> bool {
    res.events.iter().any(|e| e.ty == ty)
}

// ---------------------------------------------------------------------------
// T1..T3 binding
// ---------------------------------------------------------------------------

#[test]
fn t1_bind_with_valid_attestation() {
    let mut s = Suite::new();
    let human = s.human.clone();
    let expiry = s.now() + 7 * DAY;
    let msg = s.bind_msg_with(&s.attestor.clone(), &human, "did:me:alice", expiry);
    let res = s.exec(&human, &msg, &[]).unwrap();
    assert!(has_event(&res, "wasm-principal_bind"));

    let p = s.principal(&human).unwrap();
    assert_eq!(p.did_hash, did_hash("did:me:alice"));
    assert_eq!(p.attested_until, expiry);
    assert!(p.bound);
    assert_eq!(p.revocation_epoch, 0);

    let by_did: Option<PrincipalView> = s.q(&QueryMsg::PrincipalByDid {
        did_hash: did_hash("did:me:alice"),
    });
    assert_eq!(by_did.unwrap().owner, human.to_string());
    assert_eq!(s.reputation(&human).score, 500);
}

#[test]
fn t2_bind_rejects_bad_attestations() {
    let mut s = Suite::new();
    let human = s.human.clone();
    let human2 = s.human2.clone();
    let now = s.now();

    // wrong attestor key
    let msg = s.bind_msg_with(&key(2), &human, "did:me:alice", now + DAY);
    assert_eq!(s.exec(&human, &msg, &[]).unwrap_err(), ContractError::InvalidSignature);

    // attestation made for another owner, submitted by human2
    let msg = s.bind_msg_with(&s.attestor.clone(), &human, "did:me:alice", now + DAY);
    assert_eq!(s.exec(&human2, &msg, &[]).unwrap_err(), ContractError::InvalidSignature);

    // expired
    let msg = s.bind_msg_with(&s.attestor.clone(), &human, "did:me:alice", now);
    assert_eq!(s.exec(&human, &msg, &[]).unwrap_err(), ContractError::AttestationExpired);

    // beyond the max TTL
    let msg = s.bind_msg_with(&s.attestor.clone(), &human, "did:me:alice", now + 8 * DAY);
    assert_eq!(s.exec(&human, &msg, &[]).unwrap_err(), ContractError::AttestationExpired);

    // garbage signature
    let mut msg = s.bind_msg_with(&s.attestor.clone(), &human, "did:me:alice", now + DAY);
    if let ExecuteMsg::BindPrincipal { attestor_sig, .. } = &mut msg {
        *attestor_sig = "00".repeat(64);
    }
    assert_eq!(s.exec(&human, &msg, &[]).unwrap_err(), ContractError::InvalidSignature);

    assert!(s.principal(&human).is_none());
}

#[test]
fn t3_second_address_cannot_bind_same_did() {
    let mut s = Suite::new();
    let (human, human2) = (s.human.clone(), s.human2.clone());
    s.bind(&human, "did:me:alice");
    let msg = s.bind_msg_with(&s.attestor.clone(), &human2, "did:me:alice", s.now() + DAY);
    assert_eq!(s.exec(&human2, &msg, &[]).unwrap_err(), ContractError::DidAlreadyBound);

    // the same address cannot switch to a second DID either
    let msg = s.bind_msg_with(&s.attestor.clone(), &human, "did:me:bob", s.now() + DAY);
    assert_eq!(s.exec(&human, &msg, &[]).unwrap_err(), ContractError::AddressAlreadyBound);

    // re-binding the same DID refreshes it
    s.advance(DAY);
    let expiry = s.now() + 7 * DAY;
    let msg = s.bind_msg_with(&s.attestor.clone(), &human, "did:me:alice", expiry);
    s.exec(&human, &msg, &[]).unwrap();
    assert_eq!(s.principal(&human).unwrap().attested_until, expiry);
}

#[test]
fn refresh_binding_extends_without_touching_agents() {
    let mut s = Suite::new();
    let human = s.human.clone();
    s.bind(&human, "did:me:alice");
    s.register(&human, 0..3, &["api:read"], 0);
    s.advance(6 * DAY);
    let expiry = s.now() + 7 * DAY;
    let payload = bind_payload(&s.chain_id(), s.contract.as_str(), human.as_str(), &did_hash("did:me:alice"), expiry);
    let sig = sign(&s.attestor, &payload);
    let res = s.exec(&human, &ExecuteMsg::RefreshBinding { expiry, attestor_sig: sig }, &[]).unwrap();
    assert!(has_event(&res, "wasm-principal_refresh"));
    assert_eq!(s.principal(&human).unwrap().attested_until, expiry);
    assert!(s.agent(0).valid);
}

#[test]
fn lapsed_binding_invalidates_agents() {
    let mut s = Suite::new();
    let human = s.human.clone();
    s.bind(&human, "did:me:alice");
    s.register(&human, 0..1, &["api:read"], 0);
    s.advance(7 * DAY);
    let a = s.agent(0);
    assert!(!a.valid);
    assert_eq!(a.reason.as_deref(), Some("unbound"));
    assert_eq!(s.reputation(&human).score, 0);
}

// ---------------------------------------------------------------------------
// T4..T6 agents
// ---------------------------------------------------------------------------

#[test]
fn t4_register_50_agents_in_one_tx() {
    let mut s = Suite::new();
    let human = s.human.clone();
    s.bind(&human, "did:me:alice");
    let agents: Vec<NewAgent> = (0..50).map(|i| s.new_agent(i, &["tickets:buy", "api:read", "pay"], 10_000)).collect();
    let res = s.exec(&human, &ExecuteMsg::RegisterAgents { agents }, &[]).unwrap();
    assert_eq!(res.events.iter().filter(|e| e.ty == "wasm-agent_register").count(), 50);
    assert_eq!(s.principal(&human).unwrap().agent_count, 50);

    // paginate: 30 + 20
    let page1: Vec<AgentView> = s.q(&QueryMsg::AgentsOf { owner: human.to_string(), start_after: None, limit: Some(100) });
    assert_eq!(page1.len(), 30);
    let page2: Vec<AgentView> = s.q(&QueryMsg::AgentsOf {
        owner: human.to_string(),
        start_after: Some(page1.last().unwrap().agent_pubkey.clone()),
        limit: Some(30),
    });
    assert_eq!(page2.len(), 20);
    for a in page1.iter().chain(page2.iter()) {
        assert!(a.valid, "{a:?}");
        assert_eq!(a.epoch, 0);
        assert_eq!(a.did_hash, did_hash("did:me:alice"));
    }

    // 51 in a batch, and 0 in a batch, are refused
    let too_many: Vec<NewAgent> = (100..151).map(|i| s.new_agent(i, &["api:read"], 0)).collect();
    assert_eq!(s.exec(&human, &ExecuteMsg::RegisterAgents { agents: too_many }, &[]).unwrap_err(), ContractError::BatchTooLarge);
    assert_eq!(s.exec(&human, &ExecuteMsg::RegisterAgents { agents: vec![] }, &[]).unwrap_err(), ContractError::BatchTooLarge);

    // duplicate pubkey
    let dup = vec![s.new_agent(0, &["api:read"], 0)];
    assert_eq!(s.exec(&human, &ExecuteMsg::RegisterAgents { agents: dup }, &[]).unwrap_err(), ContractError::AgentExists);
}

#[test]
fn register_requires_binding_and_respects_max() {
    let mut s = Suite::new();
    let human = s.human.clone();
    let agents = vec![s.new_agent(0, &["api:read"], 0)];
    assert_eq!(s.exec(&human, &ExecuteMsg::RegisterAgents { agents }, &[]).unwrap_err(), ContractError::NotBound);

    s.bind(&human, "did:me:alice");
    s.register(&human, 0..50, &["api:read"], 0);
    s.register(&human, 50..100, &["api:read"], 0);
    let agents = vec![s.new_agent(100, &["api:read"], 0)];
    assert_eq!(s.exec(&human, &ExecuteMsg::RegisterAgents { agents }, &[]).unwrap_err(), ContractError::TooManyAgents);

    // Kill switch resets the active count, so a fresh set can be registered.
    s.exec(&human, &ExecuteMsg::RevokeAll {}, &[]).unwrap();
    s.register(&human, 100..150, &["api:read"], 0);
    assert_eq!(s.principal(&human).unwrap().agent_count, 50);
    assert!(s.agent(100).valid);
    assert!(!s.agent(0).valid);
}

#[test]
fn t5_revoke_all_invalidates_every_agent() {
    let mut s = Suite::new();
    let human = s.human.clone();
    s.bind(&human, "did:me:alice");
    s.register(&human, 0..50, &["tickets:buy", "pay"], 10_000);
    let res = s.exec(&human, &ExecuteMsg::RevokeAll {}, &[]).unwrap();
    let ev = res.events.iter().find(|e| e.ty == "wasm-revoke_all").unwrap();
    assert!(ev.attributes.iter().any(|a| a.key == "new_epoch" && a.value == "1"));
    for i in 0..50 {
        let a = s.agent(i);
        assert!(!a.valid);
        assert_eq!(a.reason.as_deref(), Some("epoch"));
        assert_eq!(a.principal_epoch, 1);
    }
    let p = s.principal(&human).unwrap();
    assert_eq!(p.revocation_epoch, 1);
    assert_eq!(p.revocations, 1);
}

#[test]
fn revoke_single_agent_and_update() {
    let mut s = Suite::new();
    let (human, human2) = (s.human.clone(), s.human2.clone());
    s.bind(&human, "did:me:alice");
    s.register(&human, 0..2, &["api:read"], 0);
    let pk0 = pubkey_hex(&agent_key(0));

    // only the owner can update or revoke
    let upd = ExecuteMsg::UpdateAgent { agent_pubkey: pk0.clone(), scopes: Some(vec!["pay".into()]), daily_spend_cap: Some(Uint128::new(5)), expiry: None, label: Some("renamed".into()) };
    assert_eq!(s.exec(&human2, &upd, &[]).unwrap_err(), ContractError::Unauthorized);
    s.exec(&human, &upd, &[]).unwrap();
    let a = s.agent(0);
    assert_eq!(a.scopes, vec!["pay".to_string()]);
    assert_eq!(a.daily_spend_cap, Uint128::new(5));
    assert_eq!(a.label, "renamed");

    assert_eq!(s.exec(&human2, &ExecuteMsg::RevokeAgent { agent_pubkey: pk0.clone() }, &[]).unwrap_err(), ContractError::Unauthorized);
    s.exec(&human, &ExecuteMsg::RevokeAgent { agent_pubkey: pk0.clone() }, &[]).unwrap();
    assert_eq!(s.agent(0).reason.as_deref(), Some("revoked"));
    assert!(s.agent(1).valid);
    let p = s.principal(&human).unwrap();
    assert_eq!(p.agent_count, 1);
    assert_eq!(p.revocations, 1);
}

#[test]
fn t6_agent_past_expiry() {
    let mut s = Suite::new();
    let human = s.human.clone();
    s.bind(&human, "did:me:alice");
    let mut a = s.new_agent(0, &["api:read"], 0);
    a.expiry = s.now() + 100;
    s.exec(&human, &ExecuteMsg::RegisterAgents { agents: vec![a] }, &[]).unwrap();
    assert!(s.agent(0).valid);
    s.advance(100);
    let view = s.agent(0);
    assert!(!view.valid);
    assert_eq!(view.reason.as_deref(), Some("expired"));
}

// ---------------------------------------------------------------------------
// T7..T9 payments
// ---------------------------------------------------------------------------

fn funded_suite(agents: usize, agent_cap: u128, human_cap: u128) -> Suite {
    let mut s = Suite::new();
    let human = s.human.clone();
    s.bind(&human, "did:me:alice");
    s.register(&human, 0..agents, &["tickets:buy", "api:read", "pay"], agent_cap);
    s.exec(&human, &ExecuteMsg::Deposit {}, &coins(1_000_000, DENOM)).unwrap();
    s.exec(&human, &ExecuteMsg::SetHumanCap { daily_cap: Uint128::new(human_cap) }, &[]).unwrap();
    s
}

#[test]
fn t7_fifty_agents_share_one_human_cap() {
    // 1 MEC vault, 0.1 MEC shared cap, 50 agents pay 0.01 MEC each (6 decimals assumed).
    let mut s = funded_suite(50, 10_000, 100_000);
    let (relayer, merchant, human) = (s.relayer.clone(), s.merchant.clone(), s.human.clone());
    let mut ok = 0;
    let mut capped = 0;
    for i in 0..50 {
        let msg = s.pay_msg(i, &merchant, 10_000, 1);
        match s.exec(&relayer, &msg, &[]) {
            Ok(res) => {
                assert!(has_event(&res, "wasm-pay"));
                ok += 1;
            }
            Err(ContractError::HumanCapExceeded) => capped += 1,
            Err(e) => panic!("unexpected {e:?}"),
        }
    }
    assert_eq!(ok, 10);
    assert_eq!(capped, 40);
    assert_eq!(s.balance(&merchant), 100_000);
    let vault: Uint128 = s.q(&QueryMsg::Vault { owner: human.to_string() });
    assert_eq!(vault, Uint128::new(900_000));
    let spend: SpendResponse = s.q(&QueryMsg::Spend { owner: human.to_string(), day: None });
    assert_eq!(spend.human_spent, Uint128::new(100_000));
    assert_eq!(spend.human_cap, Uint128::new(100_000));

    // a new UTC day resets the shared cap
    s.advance(DAY);
    let msg = s.pay_msg(10, &merchant, 10_000, 1);
    s.exec(&relayer, &msg, &[]).unwrap();
}

#[test]
fn t8_replayed_or_skipped_nonce() {
    let mut s = funded_suite(1, 50_000, 100_000);
    let (relayer, merchant) = (s.relayer.clone(), s.merchant.clone());
    let first = s.pay_msg(0, &merchant, 1_000, 1);
    s.exec(&relayer, &first, &[]).unwrap();
    assert_eq!(s.agent(0).nonce, 1);
    // replay the exact same intent
    assert_eq!(s.exec(&relayer, &first, &[]).unwrap_err(), ContractError::BadNonce { expected: 2 });
    // skip ahead
    let skipped = s.pay_msg(0, &merchant, 1_000, 3);
    assert_eq!(s.exec(&relayer, &skipped, &[]).unwrap_err(), ContractError::BadNonce { expected: 2 });
    let next = s.pay_msg(0, &merchant, 1_000, 2);
    s.exec(&relayer, &next, &[]).unwrap();
}

#[test]
fn t9_pay_without_pay_scope() {
    let mut s = Suite::new();
    let human = s.human.clone();
    s.bind(&human, "did:me:alice");
    s.register(&human, 0..1, &["tickets:buy"], 10_000);
    s.exec(&human, &ExecuteMsg::Deposit {}, &coins(100_000, DENOM)).unwrap();
    s.exec(&human, &ExecuteMsg::SetHumanCap { daily_cap: Uint128::new(100_000) }, &[]).unwrap();
    let (relayer, merchant) = (s.relayer.clone(), s.merchant.clone());
    let msg = s.pay_msg(0, &merchant, 1_000, 1);
    assert_eq!(s.exec(&relayer, &msg, &[]).unwrap_err(), ContractError::invalid("scope"));
}

#[test]
fn pay_rejections() {
    let mut s = funded_suite(2, 10_000, 1_000_000);
    let (relayer, merchant, human) = (s.relayer.clone(), s.merchant.clone(), s.human.clone());

    // per-agent cap
    let msg = s.pay_msg(0, &merchant, 10_001, 1);
    assert_eq!(s.exec(&relayer, &msg, &[]).unwrap_err(), ContractError::AgentCapExceeded);

    // tampered amount (relayer cannot change the intent)
    let mut msg = s.pay_msg(0, &merchant, 1_000, 1);
    if let ExecuteMsg::PaySigned { amount, .. } = &mut msg {
        *amount = Uint128::new(2_000);
    }
    assert_eq!(s.exec(&relayer, &msg, &[]).unwrap_err(), ContractError::InvalidSignature);

    // tampered recipient
    let mut msg = s.pay_msg(0, &merchant, 1_000, 1);
    if let ExecuteMsg::PaySigned { to, .. } = &mut msg {
        *to = relayer.to_string();
    }
    assert_eq!(s.exec(&relayer, &msg, &[]).unwrap_err(), ContractError::InvalidSignature);

    // signed by another agent's key
    let mut msg = s.pay_msg(0, &merchant, 1_000, 1);
    if let ExecuteMsg::PaySigned { agent_pubkey, .. } = &mut msg {
        *agent_pubkey = pubkey_hex(&agent_key(1));
    }
    assert_eq!(s.exec(&relayer, &msg, &[]).unwrap_err(), ContractError::InvalidSignature);

    // expired intent
    let msg = s.pay_msg(0, &merchant, 1_000, 1);
    s.advance(301);
    assert_eq!(s.exec(&relayer, &msg, &[]).unwrap_err(), ContractError::IntentExpired);

    // insufficient vault
    s.exec(&human, &ExecuteMsg::Withdraw { amount: Uint128::new(995_000) }, &[]).unwrap();
    let msg = s.pay_msg(0, &merchant, 6_000, 1);
    assert_eq!(s.exec(&relayer, &msg, &[]).unwrap_err(), ContractError::InsufficientVault);

    // revoked
    s.exec(&human, &ExecuteMsg::RevokeAll {}, &[]).unwrap();
    let msg = s.pay_msg(0, &merchant, 1_000, 1);
    assert_eq!(s.exec(&relayer, &msg, &[]).unwrap_err(), ContractError::invalid("epoch"));
}

#[test]
fn vault_deposit_withdraw() {
    let mut s = Suite::new();
    let human = s.human.clone();
    assert_eq!(s.exec(&human, &ExecuteMsg::Deposit {}, &coins(100, DENOM)).unwrap_err(), ContractError::NotBound);
    s.bind(&human, "did:me:alice");
    assert_eq!(s.exec(&human, &ExecuteMsg::Deposit {}, &[]).unwrap_err(), ContractError::WrongDenom);
    s.exec(&human, &ExecuteMsg::Deposit {}, &coins(500, DENOM)).unwrap();
    assert_eq!(s.exec(&human, &ExecuteMsg::Withdraw { amount: Uint128::new(501) }, &[]).unwrap_err(), ContractError::InsufficientVault);
    let before = s.balance(&human);
    s.exec(&human, &ExecuteMsg::Withdraw { amount: Uint128::new(200) }, &[]).unwrap();
    assert_eq!(s.balance(&human), before + 200);
    let vault: Uint128 = s.q(&QueryMsg::Vault { owner: human.to_string() });
    assert_eq!(vault, Uint128::new(300));
}

// ---------------------------------------------------------------------------
// T10..T12 services, receipts, reports, validation
// ---------------------------------------------------------------------------

#[test]
fn t10_non_operator_cannot_post_receipts_or_reports() {
    let mut s = Suite::new();
    let human = s.human.clone();
    s.bind(&human, "did:me:alice");
    s.register(&human, 0..1, &["api:read"], 0);
    s.register_service("ticketdrop-demo");
    let receipt = ExecuteMsg::SubmitReceipt { service_id: "ticketdrop-demo".into(), epoch: 0, merkle_root: "cd".repeat(32), total_units: 4, humans: 2 };
    assert_eq!(s.exec(&human, &receipt, &[]).unwrap_err(), ContractError::Unauthorized);
    let report = ExecuteMsg::Report { service_id: "ticketdrop-demo".into(), agent_pubkey: pubkey_hex(&agent_key(0)), evidence_hash: "ef".repeat(32) };
    assert_eq!(s.exec(&human, &report, &[]).unwrap_err(), ContractError::Unauthorized);
    let update = ExecuteMsg::UpdatePolicy { service_id: "ticketdrop-demo".into(), policy_hash: "00".repeat(32), gateway_pubkey: None, url: None };
    assert_eq!(s.exec(&human, &update, &[]).unwrap_err(), ContractError::Unauthorized);
}

#[test]
fn receipts_per_epoch() {
    let mut s = Suite::new();
    s.register_service("ticketdrop-demo");
    let op = s.operator.clone();
    let epoch = s.now() / 600;
    let msg = |epoch: u64| ExecuteMsg::SubmitReceipt { service_id: "ticketdrop-demo".into(), epoch, merkle_root: "cd".repeat(32), total_units: 4, humans: 2 };
    let res = s.exec(&op, &msg(epoch - 1), &[]).unwrap();
    assert!(has_event(&res, "wasm-receipt"));
    assert_eq!(s.exec(&op, &msg(epoch - 1), &[]).unwrap_err(), ContractError::ReceiptExists);
    assert_eq!(s.exec(&op, &msg(epoch + 1), &[]).unwrap_err(), ContractError::FutureEpoch);
    let r: Option<Receipt> = s.q(&QueryMsg::Receipt { service_id: "ticketdrop-demo".into(), epoch: epoch - 1 });
    let r = r.unwrap();
    assert_eq!((r.total_units, r.humans), (4, 2));

    // duplicate service id
    let dup = ExecuteMsg::RegisterService { service_id: "ticketdrop-demo".into(), gateway_pubkey: pubkey_hex(&key(9)), policy_hash: "ab".repeat(32), url: "https://x.io".into() };
    assert_eq!(s.exec(&op, &dup, &[]).unwrap_err(), ContractError::ServiceExists);
}

#[test]
fn t11_report_lowers_reputation_and_moves_no_funds() {
    let mut s = funded_suite(1, 10_000, 100_000);
    let (human, op) = (s.human.clone(), s.operator.clone());
    s.register_service("ticketdrop-demo");
    s.verify_service("ticketdrop-demo");
    assert_eq!(s.reputation(&human).score, 500);

    let human_bal = s.balance(&human);
    let contract_bal = s.balance(&s.contract.clone());
    let vault_before: Uint128 = s.q(&QueryMsg::Vault { owner: human.to_string() });

    let res = s
        .exec(&op, &ExecuteMsg::Report { service_id: "ticketdrop-demo".into(), agent_pubkey: pubkey_hex(&agent_key(0)), evidence_hash: "ef".repeat(32) }, &[])
        .unwrap();
    let ev = res.events.iter().find(|e| e.ty == "wasm-report").unwrap();
    assert!(ev.attributes.iter().any(|a| a.key == "id" && a.value == "1"));
    assert!(ev.attributes.iter().any(|a| a.key == "counted" && a.value == "true"));

    let rep = s.reputation(&human);
    assert_eq!(rep.score, 400);
    assert_eq!(rep.reports_against, 1);
    assert_eq!(s.balance(&human), human_bal);
    assert_eq!(s.balance(&s.contract.clone()), contract_bal);
    let vault_after: Uint128 = s.q(&QueryMsg::Vault { owner: human.to_string() });
    assert_eq!(vault_after, vault_before);

    // tenure helps, revocations hurt
    s.advance(10 * DAY);
    let expiry = s.now() + 7 * DAY;
    let msg = s.bind_msg_with(&s.attestor.clone(), &human, "did:me:alice", expiry);
    s.exec(&human, &msg, &[]).unwrap();
    s.exec(&human, &ExecuteMsg::RevokeAll {}, &[]).unwrap();
    assert_eq!(s.reputation(&human).score, 500 + 20 - 100 - 20);
}

#[test]
fn t12_fields_containing_pipe_are_rejected() {
    let mut s = Suite::new();
    let (human, op) = (s.human.clone(), s.operator.clone());
    s.bind(&human, "did:me:alice");

    let mut a = s.new_agent(0, &["api:read"], 0);
    a.label = "evil|label".into();
    assert_eq!(s.exec(&human, &ExecuteMsg::RegisterAgents { agents: vec![a] }, &[]).unwrap_err(), ContractError::PipeInField);

    let a = s.new_agent(0, &["api:read|pay"], 0);
    assert_eq!(s.exec(&human, &ExecuteMsg::RegisterAgents { agents: vec![a] }, &[]).unwrap_err(), ContractError::PipeInField);

    let svc = ExecuteMsg::RegisterService { service_id: "svc|x".into(), gateway_pubkey: pubkey_hex(&key(9)), policy_hash: "ab".repeat(32), url: "https://x.io".into() };
    assert_eq!(s.exec(&op, &svc, &[]).unwrap_err(), ContractError::PipeInField);

    let svc = ExecuteMsg::RegisterService { service_id: "svc-x".into(), gateway_pubkey: pubkey_hex(&key(9)), policy_hash: "ab".repeat(32), url: "https://x.io/a|b".into() };
    assert_eq!(s.exec(&op, &svc, &[]).unwrap_err(), ContractError::PipeInField);

    let mut msg = s.bind_msg_with(&s.attestor.clone(), &human, "did:me:alice", s.now() + DAY);
    if let ExecuteMsg::BindPrincipal { did_hash, .. } = &mut msg {
        did_hash.replace_range(0..1, "|");
    }
    assert_eq!(s.exec(&human, &msg, &[]).unwrap_err(), ContractError::PipeInField);

    // other shape checks
    let a = s.new_agent(0, &["Bad-Upper"], 0);
    assert_eq!(s.exec(&human, &ExecuteMsg::RegisterAgents { agents: vec![a] }, &[]).unwrap_err(), ContractError::InvalidScope);
    let mut a = s.new_agent(0, &["api:read"], 0);
    a.agent_pubkey = "04".to_string() + &"11".repeat(32);
    assert_eq!(s.exec(&human, &ExecuteMsg::RegisterAgents { agents: vec![a] }, &[]).unwrap_err(), ContractError::InvalidPubkey);
}

#[test]
fn admin_rotates_attestor() {
    let mut s = Suite::new();
    let (admin, human) = (s.admin.clone(), s.human.clone());
    let new_key = key(7);
    let rotate = ExecuteMsg::UpdateConfig { attestor_pubkey: Some(Binary::from(pubkey_bytes(&new_key))), epoch_secs: None, bind_ttl_max_secs: None, max_agents_per_principal: None };
    assert_eq!(s.exec(&human, &rotate, &[]).unwrap_err(), ContractError::Unauthorized);
    s.exec(&admin, &rotate, &[]).unwrap();
    // old attestor no longer accepted, new one is
    let msg = s.bind_msg_with(&s.attestor.clone(), &human, "did:me:alice", s.now() + DAY);
    assert_eq!(s.exec(&human, &msg, &[]).unwrap_err(), ContractError::InvalidSignature);
    let msg = s.bind_msg_with(&new_key, &human, "did:me:alice", s.now() + DAY);
    s.exec(&human, &msg, &[]).unwrap();
}

#[test]
fn bonds_are_never_slashed() {
    let mut s = Suite::new();
    let human = s.human.clone();
    s.bind(&human, "did:me:alice");
    s.exec(&human, &ExecuteMsg::PostBond {}, &coins(1_000, DENOM)).unwrap();
    assert_eq!(s.principal(&human).unwrap().bond, Uint128::new(1_000));
    assert_eq!(s.exec(&human, &ExecuteMsg::WithdrawBond { amount: Uint128::new(1_001) }, &[]).unwrap_err(), ContractError::InsufficientBond);
    s.exec(&human, &ExecuteMsg::WithdrawBond { amount: Uint128::new(1_000) }, &[]).unwrap();
    assert_eq!(s.principal(&human).unwrap().bond, Uint128::zero());
}

#[test]
fn reports_only_count_from_verified_services_once_per_day() {
    let mut s = Suite::new();
    let (human, admin) = (s.human.clone(), s.admin.clone());
    s.bind(&human, "did:me:alice");
    s.register(&human, 0..2, &["api:read"], 0);
    s.register_service("griefer-svc");

    // A freshly registered (unverified) service cannot move reputation.
    for _ in 0..5 {
        let res = s.report("griefer-svc", 0);
        let ev = res.events.iter().find(|e| e.ty == "wasm-report").unwrap();
        assert!(ev.attributes.iter().any(|a| a.key == "counted" && a.value == "false"));
    }
    assert_eq!(s.reputation(&human).score, 500);

    // Only the admin can verify.
    let verify = ExecuteMsg::VerifyService { service_id: "griefer-svc".into(), verified: true };
    assert_eq!(s.exec(&human, &verify, &[]).unwrap_err(), ContractError::Unauthorized);
    let missing = ExecuteMsg::VerifyService { service_id: "nope".into(), verified: true };
    assert_eq!(s.exec(&admin, &missing, &[]).unwrap_err(), ContractError::ServiceNotFound);
    s.exec(&admin, &verify, &[]).unwrap();
    let svc: Option<pentos::state::Service> = s.q(&QueryMsg::Service { service_id: "griefer-svc".into() });
    assert!(svc.unwrap().verified);

    // Verified: first report of the day counts, repeats the same day do not
    // (even for another agent of the same human).
    s.report("griefer-svc", 0);
    s.report("griefer-svc", 0);
    s.report("griefer-svc", 1);
    let rep = s.reputation(&human);
    assert_eq!(rep.reports_against, 1);
    assert_eq!(rep.score, 400);

    // Next UTC day counts again.
    s.advance(DAY);
    s.report("griefer-svc", 0);
    assert_eq!(s.reputation(&human).reports_against, 2);
}

#[test]
fn demo_runs_repeat_same_day_without_dropping_below_policy_minimum() {
    // Spec 21: the demo must run 3x in a row. Each run: one scrape report from
    // the verified TicketDrop service + one RevokeAll + 50 fresh agents.
    let mut s = Suite::new();
    let human = s.human.clone();
    s.bind(&human, "did:me:alice");
    s.register_service("ticketdrop-demo");
    s.verify_service("ticketdrop-demo");
    for run in 0..3 {
        let base = run * 50;
        s.register(&human, base..base + 50, &["tickets:buy", "api:read", "pay"], 10_000);
        s.report("ticketdrop-demo", base);
        s.exec(&human, &ExecuteMsg::RevokeAll {}, &[]).unwrap();
    }
    let rep = s.reputation(&human);
    assert_eq!(rep.score, 500 - 100 - 3 * 20);
    assert!(rep.score >= 300, "policy min_reputation is 300");
}
