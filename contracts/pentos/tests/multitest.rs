//! Spec 8.10 test matrix (T1..T12) plus extra coverage, against cw-multi-test.

use cosmwasm_std::testing::MockApi;
use cosmwasm_std::{coins, Addr, Binary, Coin, Empty, Uint128};
use cw_multi_test::{App, AppBuilder, Contract, ContractWrapper, Executor};
use k256::ecdsa::SigningKey;
use sha2::{Digest, Sha256};

use pentos::contract::{execute, instantiate, migrate, query};
use pentos::msg::{
    AgentSpendResponse, AgentView, ExecuteMsg, InstantiateMsg, NewAgent, PrincipalView, QueryMsg,
    ReputationView, SpendResponse,
};
use pentos::sig::{bind_payload, did_hash, pay_payload, register_payload};
use pentos::state::Receipt;
use pentos::ContractError;

const DENOM: &str = "umec";
const OTHER_DENOM: &str = "uatom";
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
                        .init_balance(storage, a, vec![Coin::new(10_000_000, DENOM), Coin::new(1_000_000, OTHER_DENOM)])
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

    /// Registration proof: agent i's key signs pentos/reg/v1|chain|contract|owner|pubkey.
    fn reg_sig(&self, signer: &SigningKey, owner: &Addr, pubkey: &str) -> String {
        let payload = register_payload(&self.chain_id(), self.contract.as_str(), owner.as_str(), pubkey);
        sign(signer, &payload)
    }

    /// A NewAgent for `self.human`.
    fn new_agent(&self, i: usize, scopes: &[&str], cap: u128) -> NewAgent {
        self.new_agent_for(&self.human, i, scopes, cap)
    }

    fn new_agent_for(&self, owner: &Addr, i: usize, scopes: &[&str], cap: u128) -> NewAgent {
        let pk = pubkey_hex(&agent_key(i));
        NewAgent {
            sig: self.reg_sig(&agent_key(i), owner, &pk),
            agent_pubkey: pk,
            label: format!("swarm-{i:02}"),
            scopes: scopes.iter().map(|s| s.to_string()).collect(),
            daily_spend_cap: Uint128::new(cap),
            expiry: self.now() + 30 * DAY,
        }
    }

    fn register(&mut self, owner: &Addr, range: std::ops::Range<usize>, scopes: &[&str], cap: u128) {
        let agents = range.map(|i| self.new_agent_for(owner, i, scopes, cap)).collect();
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
        self.exec(&admin, &ExecuteMsg::VerifyService { service_id: id.to_string(), verified: true, expect_gateway_pubkey: None, expect_url: None, expect_policy_hash: None }, &[])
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

/// Value of attribute `key` on the first event of type `ty`.
fn attr(res: &cw_multi_test::AppResponse, ty: &str, key: &str) -> Option<String> {
    res.events
        .iter()
        .find(|e| e.ty == ty)
        .and_then(|e| e.attributes.iter().find(|a| a.key == key))
        .map(|a| a.value.clone())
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
    assert_eq!(attr(&res, "wasm-principal_bind", "owner").as_deref(), Some(human.as_str()));
    assert_eq!(attr(&res, "wasm-principal_bind", "did_hash"), Some(did_hash("did:me:alice")));
    assert_eq!(attr(&res, "wasm-principal_bind", "attested_until"), Some(expiry.to_string()));
    assert!(!has_event(&res, "wasm-principal_detach"));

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
    assert_eq!(s.exec(&human, &ExecuteMsg::RegisterAgents { agents: vec![] }, &[]).unwrap_err(), ContractError::EmptyBatch);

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

    // The operator of service A cannot act on service B.
    let op_a = s.operator.clone();
    let op_b = s.app.api().addr_make("operator-b");
    s.exec(
        &op_b,
        &ExecuteMsg::RegisterService { service_id: "other-svc".into(), gateway_pubkey: pubkey_hex(&key(8)), policy_hash: "ab".repeat(32), url: "https://b.example".into() },
        &[],
    )
    .unwrap();
    let on_b = |m: &ExecuteMsg| -> ExecuteMsg {
        let mut v = serde_json::to_value(m).unwrap();
        let inner = v.as_object_mut().unwrap().values_mut().next().unwrap();
        inner["service_id"] = "other-svc".into();
        serde_json::from_value(v).unwrap()
    };
    assert_eq!(s.exec(&op_a, &on_b(&receipt), &[]).unwrap_err(), ContractError::Unauthorized);
    assert_eq!(s.exec(&op_a, &on_b(&report), &[]).unwrap_err(), ContractError::Unauthorized);
    assert_eq!(s.exec(&op_a, &on_b(&update), &[]).unwrap_err(), ContractError::Unauthorized);
    // and the real operator of B can
    s.exec(&op_b, &on_b(&update), &[]).unwrap();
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
    // the epoch still in progress is not closed yet
    assert_eq!(s.exec(&op, &msg(epoch), &[]).unwrap_err(), ContractError::FutureEpoch);
    // sanity: at least one human, and no more humans than units
    let bad = |humans: u32, total_units: u64| ExecuteMsg::SubmitReceipt { service_id: "ticketdrop-demo".into(), epoch: epoch - 2, merkle_root: "cd".repeat(32), total_units, humans };
    assert_eq!(s.exec(&op, &bad(0, 4), &[]).unwrap_err(), ContractError::field("humans"));
    assert_eq!(s.exec(&op, &bad(5, 4), &[]).unwrap_err(), ContractError::field("humans"));
    assert_eq!(s.exec(&op, &bad(1, 0), &[]).unwrap_err(), ContractError::field("humans"));
    let short_root = ExecuteMsg::SubmitReceipt { service_id: "ticketdrop-demo".into(), epoch: epoch - 2, merkle_root: "cd".repeat(31), total_units: 4, humans: 2 };
    assert_eq!(s.exec(&op, &short_root, &[]).unwrap_err(), ContractError::field("merkle_root"));
    s.exec(&op, &bad(4, 4), &[]).unwrap();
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

    // pay `to`
    s.register(&human, 1..2, &["pay"], 10_000);
    let mut pay = s.pay_msg(1, &s.merchant.clone(), 100, 1);
    if let ExecuteMsg::PaySigned { to, .. } = &mut pay {
        to.push_str("|x");
    }
    assert_eq!(s.exec(&s.relayer.clone(), &pay, &[]).unwrap_err(), ContractError::PipeInField);

    // RefreshBinding: its only string field is the attestor signature
    let refresh = ExecuteMsg::RefreshBinding { expiry: s.now() + DAY, attestor_sig: format!("{}|{}", "ab".repeat(32), "cd".repeat(31)) };
    assert_eq!(s.exec(&human, &refresh, &[]).unwrap_err(), ContractError::PipeInField);

    // registration proof
    let mut a = s.new_agent(2, &["api:read"], 0);
    a.sig = format!("{}|", &a.sig[..127]);
    assert_eq!(s.exec(&human, &ExecuteMsg::RegisterAgents { agents: vec![a] }, &[]).unwrap_err(), ContractError::PipeInField);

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
    let rotate = ExecuteMsg::UpdateConfig { attestor_pubkey: Some(Binary::from(pubkey_bytes(&new_key))), bind_ttl_max_secs: None, max_agents_per_principal: None };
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
    let verify = ExecuteMsg::VerifyService { service_id: "griefer-svc".into(), verified: true, expect_gateway_pubkey: None, expect_url: None, expect_policy_hash: None };
    assert_eq!(s.exec(&human, &verify, &[]).unwrap_err(), ContractError::Unauthorized);
    let missing = ExecuteMsg::VerifyService { service_id: "nope".into(), verified: true, expect_gateway_pubkey: None, expect_url: None, expect_policy_hash: None };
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

// ---------------------------------------------------------------------------
// audit fixes
// ---------------------------------------------------------------------------

fn high_s(sig_hex: &str) -> String {
    let low = k256::ecdsa::Signature::from_slice(&hex::decode(sig_hex).unwrap()).unwrap();
    let (r, s) = low.split_scalars();
    let high = k256::ecdsa::Signature::from_scalars(r.to_bytes(), (-*s).to_bytes()).unwrap();
    hex::encode(high.to_bytes())
}

#[test]
fn did_rebind_after_lapse_detaches_the_old_principal() {
    let mut s = Suite::new();
    let (human, human2) = (s.human.clone(), s.human2.clone());
    s.bind(&human, "did:me:alice");
    s.register(&human, 0..3, &["pay"], 10_000);
    s.exec(&human, &ExecuteMsg::Deposit {}, &coins(5_000, DENOM)).unwrap();
    s.exec(&human, &ExecuteMsg::PostBond {}, &coins(700, DENOM)).unwrap();
    let epoch_before = s.principal(&human).unwrap().revocation_epoch;

    // while the binding is live, and during the grace day after it lapses: refused
    let msg = s.bind_msg_with(&s.attestor.clone(), &human2, "did:me:alice", s.now() + DAY);
    assert_eq!(s.exec(&human2, &msg, &[]).unwrap_err(), ContractError::DidAlreadyBound);
    s.advance(7 * DAY);
    assert!(!s.principal(&human).unwrap().bound);
    let msg = s.bind_msg_with(&s.attestor.clone(), &human2, "did:me:alice", s.now() + DAY);
    assert_eq!(s.exec(&human2, &msg, &[]).unwrap_err(), ContractError::DidAlreadyBound);
    s.advance(DAY - 1);
    let msg = s.bind_msg_with(&s.attestor.clone(), &human2, "did:me:alice", s.now() + DAY);
    assert_eq!(s.exec(&human2, &msg, &[]).unwrap_err(), ContractError::DidAlreadyBound);

    // after the grace period a new address with a fresh attestation takes the DID
    s.advance(1);
    let msg = s.bind_msg_with(&s.attestor.clone(), &human2, "did:me:alice", s.now() + DAY);
    let res = s.exec(&human2, &msg, &[]).unwrap();
    assert_eq!(attr(&res, "wasm-principal_detach", "owner").as_deref(), Some(human.as_str()));
    assert_eq!(attr(&res, "wasm-principal_detach", "did_hash"), Some(did_hash("did:me:alice")));
    assert_eq!(attr(&res, "wasm-principal_detach", "reason").as_deref(), Some("rebind"));
    assert_eq!(attr(&res, "wasm-principal_bind", "owner").as_deref(), Some(human2.as_str()));

    let by_did: Option<PrincipalView> = s.q(&QueryMsg::PrincipalByDid { did_hash: did_hash("did:me:alice") });
    assert_eq!(by_did.unwrap().owner, human2.to_string());

    // the old principal no longer maps to the DID; its agents are dead
    let old = s.principal(&human).unwrap();
    assert_eq!(old.did_hash, "");
    assert!(!old.bound);
    assert_eq!(old.revocation_epoch, epoch_before + 1);
    assert_eq!(old.agent_count, 0);
    for i in 0..3 {
        let a = s.agent(i);
        assert!(!a.valid);
        // detaching bumped the epoch: a hard refusal, even where require_bound is off
        assert_eq!(a.reason.as_deref(), Some("epoch"));
        assert_eq!(a.did_hash, "");
    }
    assert_eq!(s.reputation(&human).score, 0);

    // the old address can neither refresh, deposit, register nor bond again ...
    let refresh_payload = bind_payload(&s.chain_id(), s.contract.as_str(), human.as_str(), "", s.now() + DAY);
    let refresh = ExecuteMsg::RefreshBinding { expiry: s.now() + DAY, attestor_sig: sign(&s.attestor, &refresh_payload) };
    assert_eq!(s.exec(&human, &refresh, &[]).unwrap_err(), ContractError::NotBound);
    assert_eq!(s.exec(&human, &ExecuteMsg::Deposit {}, &coins(1, DENOM)).unwrap_err(), ContractError::NotBound);
    assert_eq!(s.exec(&human, &ExecuteMsg::PostBond {}, &coins(1, DENOM)).unwrap_err(), ContractError::NotBound);
    let agents = vec![s.new_agent(10, &["pay"], 0)];
    assert_eq!(s.exec(&human, &ExecuteMsg::RegisterAgents { agents }, &[]).unwrap_err(), ContractError::NotBound);
    // ... nor take the DID back
    let msg = s.bind_msg_with(&s.attestor.clone(), &human, "did:me:alice", s.now() + DAY);
    assert_eq!(s.exec(&human, &msg, &[]).unwrap_err(), ContractError::DidAlreadyBound);

    // but its funds were neither lost nor moved: vault and bond stay withdrawable
    let vault: Uint128 = s.q(&QueryMsg::Vault { owner: human.to_string() });
    assert_eq!(vault, Uint128::new(5_000));
    let vault2: Uint128 = s.q(&QueryMsg::Vault { owner: human2.to_string() });
    assert_eq!(vault2, Uint128::zero());
    let before = s.balance(&human);
    s.exec(&human, &ExecuteMsg::Withdraw { amount: Uint128::new(5_000) }, &[]).unwrap();
    s.exec(&human, &ExecuteMsg::WithdrawBond { amount: Uint128::new(700) }, &[]).unwrap();
    assert_eq!(s.balance(&human), before + 5_700);

    // the old address may bind a different DID; its old agents stay dead
    let msg = s.bind_msg_with(&s.attestor.clone(), &human, "did:me:carol", s.now() + DAY);
    s.exec(&human, &msg, &[]).unwrap();
    let p = s.principal(&human).unwrap();
    assert_eq!(p.did_hash, did_hash("did:me:carol"));
    assert!(p.bound);
    assert_eq!(s.agent(0).reason.as_deref(), Some("epoch"));
    s.register(&human, 10..11, &["pay"], 0);
    assert!(s.agent(10).valid);

    // and the new owner of alice works normally
    s.register(&human2, 20..21, &["pay"], 0);
    assert!(s.agent(20).valid);
    assert_eq!(s.agent(20).did_hash, did_hash("did:me:alice"));
}

#[test]
fn paying_after_the_binding_lapses_fails() {
    let mut s = funded_suite(1, 10_000, 100_000);
    let (relayer, merchant) = (s.relayer.clone(), s.merchant.clone());
    s.advance(7 * DAY);
    let msg = s.pay_msg(0, &merchant, 1_000, 1);
    assert_eq!(s.exec(&relayer, &msg, &[]).unwrap_err(), ContractError::invalid("unbound"));
}

#[test]
fn admin_unbind_frees_a_did() {
    let mut s = funded_suite(2, 10_000, 100_000);
    let (admin, human, human2, relayer, merchant) = (s.admin.clone(), s.human.clone(), s.human2.clone(), s.relayer.clone(), s.merchant.clone());
    let dh = did_hash("did:me:alice");

    assert_eq!(s.exec(&human, &ExecuteMsg::Unbind { did_hash: dh.clone() }, &[]).unwrap_err(), ContractError::Unauthorized);
    assert_eq!(s.exec(&admin, &ExecuteMsg::Unbind { did_hash: did_hash("did:me:nobody") }, &[]).unwrap_err(), ContractError::NotBound);
    assert_eq!(s.exec(&admin, &ExecuteMsg::Unbind { did_hash: "zz".into() }, &[]).unwrap_err(), ContractError::field("did_hash"));

    // binding still live: the admin can unbind anyway (attestor-key compromise)
    let res = s.exec(&admin, &ExecuteMsg::Unbind { did_hash: dh.to_uppercase() }, &[]).unwrap();
    assert_eq!(attr(&res, "wasm-principal_unbind", "did_hash"), Some(dh.clone()));
    assert_eq!(attr(&res, "wasm-principal_unbind", "owner").as_deref(), Some(human.as_str()));
    assert_eq!(attr(&res, "wasm-principal_detach", "reason").as_deref(), Some("admin_unbind"));

    let by_did: Option<PrincipalView> = s.q(&QueryMsg::PrincipalByDid { did_hash: dh.clone() });
    assert!(by_did.is_none());
    let p = s.principal(&human).unwrap();
    assert_eq!(p.did_hash, "");
    assert!(!p.bound);
    assert_eq!(s.agent(0).reason.as_deref(), Some("epoch"));
    let msg = s.pay_msg(0, &merchant, 1_000, 1);
    assert_eq!(s.exec(&relayer, &msg, &[]).unwrap_err(), ContractError::invalid("epoch"));

    // the DID can be bound again right away, by the rightful human's new address
    let msg = s.bind_msg_with(&s.attestor.clone(), &human2, "did:me:alice", s.now() + DAY);
    let res = s.exec(&human2, &msg, &[]).unwrap();
    assert!(!has_event(&res, "wasm-principal_detach"));

    // the old address keeps its vault
    let vault: Uint128 = s.q(&QueryMsg::Vault { owner: human.to_string() });
    assert_eq!(vault, Uint128::new(1_000_000));
    s.exec(&human, &ExecuteMsg::Withdraw { amount: vault }, &[]).unwrap();
}

#[test]
fn funds_sent_to_non_payable_messages_are_refused() {
    let mut s = funded_suite(1, 10_000, 100_000);
    let (human, admin, relayer, merchant) = (s.human.clone(), s.admin.clone(), s.relayer.clone(), s.merchant.clone());
    let contract = s.contract.clone();
    let one = coins(1, DENOM);
    let pk0 = pubkey_hex(&agent_key(0));
    s.app.send_tokens(human.clone(), relayer.clone(), &one).unwrap();
    s.app.send_tokens(human.clone(), admin.clone(), &one).unwrap();
    let contract_before = s.balance(&contract);
    let human_before = s.balance(&human);

    let msgs = vec![
        s.bind_msg_with(&s.attestor.clone(), &human, "did:me:alice", s.now() + DAY),
        ExecuteMsg::RefreshBinding { expiry: s.now() + DAY, attestor_sig: "00".repeat(64) },
        ExecuteMsg::SetHumanCap { daily_cap: Uint128::new(1) },
        ExecuteMsg::RegisterAgents { agents: vec![s.new_agent(5, &["pay"], 0)] },
        ExecuteMsg::UpdateAgent { agent_pubkey: pk0.clone(), scopes: None, daily_spend_cap: None, expiry: None, label: Some("x".into()) },
        ExecuteMsg::RevokeAgent { agent_pubkey: pk0.clone() },
        ExecuteMsg::RevokeAll {},
        ExecuteMsg::Withdraw { amount: Uint128::new(1) },
        ExecuteMsg::WithdrawBond { amount: Uint128::new(1) },
        ExecuteMsg::RegisterService { service_id: "svc-pay".into(), gateway_pubkey: pubkey_hex(&key(9)), policy_hash: "ab".repeat(32), url: "https://x.io".into() },
        ExecuteMsg::AcceptAdmin {},
    ];
    for m in &msgs {
        assert_eq!(s.exec(&human, m, &one).unwrap_err(), ContractError::NonPayable, "{m:?}");
    }
    let pay = s.pay_msg(0, &merchant, 1_000, 1);
    assert_eq!(s.exec(&relayer, &pay, &one).unwrap_err(), ContractError::NonPayable);
    let admin_msgs = vec![
        ExecuteMsg::UpdateConfig { attestor_pubkey: None, bind_ttl_max_secs: Some(DAY), max_agents_per_principal: None },
        ExecuteMsg::ProposeAdmin { new_admin: human.to_string() },
        ExecuteMsg::Unbind { did_hash: did_hash("did:me:alice") },
        ExecuteMsg::VerifyService { service_id: "nope".into(), verified: true, expect_gateway_pubkey: None, expect_url: None, expect_policy_hash: None },
    ];
    for m in &admin_msgs {
        assert_eq!(s.exec(&admin, m, &one).unwrap_err(), ContractError::NonPayable, "{m:?}");
    }
    assert_eq!(s.balance(&contract), contract_before);
    assert_eq!(s.balance(&human), human_before);

    // the payable ones still work
    s.exec(&human, &ExecuteMsg::Deposit {}, &one).unwrap();
    s.exec(&human, &ExecuteMsg::PostBond {}, &one).unwrap();
}

#[test]
fn deposit_with_wrong_denom_or_several_coins() {
    let mut s = Suite::new();
    let human = s.human.clone();
    s.bind(&human, "did:me:alice");
    assert_eq!(s.exec(&human, &ExecuteMsg::Deposit {}, &coins(100, OTHER_DENOM)).unwrap_err(), ContractError::WrongDenom);
    let both = vec![Coin::new(100, DENOM), Coin::new(100, OTHER_DENOM)];
    assert_eq!(s.exec(&human, &ExecuteMsg::Deposit {}, &both).unwrap_err(), ContractError::WrongDenom);
    assert_eq!(s.exec(&human, &ExecuteMsg::PostBond {}, &both).unwrap_err(), ContractError::WrongDenom);
    let vault: Uint128 = s.q(&QueryMsg::Vault { owner: human.to_string() });
    assert_eq!(vault, Uint128::zero());
    assert_eq!(s.app.wrap().query_balance(&s.contract, OTHER_DENOM).unwrap().amount, Uint128::zero());
}

#[test]
fn high_s_signatures_are_rejected_everywhere() {
    let mut s = Suite::new();
    let (human, relayer, merchant) = (s.human.clone(), s.relayer.clone(), s.merchant.clone());

    // bind
    let mut msg = s.bind_msg_with(&s.attestor.clone(), &human, "did:me:alice", s.now() + DAY);
    if let ExecuteMsg::BindPrincipal { attestor_sig, .. } = &mut msg {
        *attestor_sig = high_s(attestor_sig);
    }
    assert_eq!(s.exec(&human, &msg, &[]).unwrap_err(), ContractError::InvalidSignature);
    s.bind(&human, "did:me:alice");

    // refresh
    let expiry = s.now() + DAY;
    let payload = bind_payload(&s.chain_id(), s.contract.as_str(), human.as_str(), &did_hash("did:me:alice"), expiry);
    let low = sign(&s.attestor, &payload);
    let refresh = ExecuteMsg::RefreshBinding { expiry, attestor_sig: high_s(&low) };
    assert_eq!(s.exec(&human, &refresh, &[]).unwrap_err(), ContractError::InvalidSignature);
    s.exec(&human, &ExecuteMsg::RefreshBinding { expiry, attestor_sig: low }, &[]).unwrap();

    // registration proof
    let mut a = s.new_agent(0, &["pay"], 10_000);
    a.sig = high_s(&a.sig);
    assert_eq!(s.exec(&human, &ExecuteMsg::RegisterAgents { agents: vec![a] }, &[]).unwrap_err(), ContractError::InvalidSignature);
    s.register(&human, 0..1, &["pay"], 10_000);

    // payment
    s.exec(&human, &ExecuteMsg::Deposit {}, &coins(10_000, DENOM)).unwrap();
    s.exec(&human, &ExecuteMsg::SetHumanCap { daily_cap: Uint128::new(10_000) }, &[]).unwrap();
    let mut pay = s.pay_msg(0, &merchant, 1_000, 1);
    let good = pay.clone();
    if let ExecuteMsg::PaySigned { sig, .. } = &mut pay {
        *sig = high_s(sig);
    }
    assert_eq!(s.exec(&relayer, &pay, &[]).unwrap_err(), ContractError::InvalidSignature);
    s.exec(&relayer, &good, &[]).unwrap();
}

#[test]
fn revoke_counts_only_agents_that_were_valid() {
    let mut s = Suite::new();
    let human = s.human.clone();
    s.bind(&human, "did:me:alice");
    s.register(&human, 0..2, &["api:read"], 0);
    let mut short = s.new_agent(2, &["api:read"], 0);
    short.expiry = s.now() + 100;
    s.exec(&human, &ExecuteMsg::RegisterAgents { agents: vec![short] }, &[]).unwrap();
    let revoke = |i: usize| ExecuteMsg::RevokeAgent { agent_pubkey: pubkey_hex(&agent_key(i)) };

    // a valid agent: counted
    let res = s.exec(&human, &revoke(0), &[]).unwrap();
    assert_eq!(attr(&res, "wasm-agent_revoke", "counted").as_deref(), Some("true"));
    assert_eq!(s.principal(&human).unwrap().revocations, 1);

    // twice: refused, nothing counted
    assert_eq!(s.exec(&human, &revoke(0), &[]).unwrap_err(), ContractError::invalid("revoked"));
    assert_eq!(s.principal(&human).unwrap().revocations, 1);

    // expired: allowed as cleanup, not counted
    s.advance(100);
    let res = s.exec(&human, &revoke(2), &[]).unwrap();
    assert_eq!(attr(&res, "wasm-agent_revoke", "counted").as_deref(), Some("false"));
    assert_eq!(s.agent(2).reason.as_deref(), Some("revoked"));
    assert_eq!(s.principal(&human).unwrap().revocations, 1);

    // killed by RevokeAll (counts once), then cleaned up for free
    s.exec(&human, &ExecuteMsg::RevokeAll {}, &[]).unwrap();
    assert_eq!(s.principal(&human).unwrap().revocations, 2);
    let res = s.exec(&human, &revoke(1), &[]).unwrap();
    assert_eq!(attr(&res, "wasm-agent_revoke", "counted").as_deref(), Some("false"));
    assert_eq!(s.principal(&human).unwrap().revocations, 2);

    // so revoking a big dead batch costs no reputation
    s.register(&human, 10..40, &["api:read"], 0);
    s.exec(&human, &ExecuteMsg::RevokeAll {}, &[]).unwrap();
    for i in 10..40 {
        s.exec(&human, &revoke(i), &[]).unwrap();
    }
    let rep = s.reputation(&human);
    assert_eq!(rep.revocations, 3);
    assert_eq!(rep.score, 500 - 3 * 20);
}

#[test]
fn registration_needs_a_proof_of_key_possession() {
    let mut s = Suite::new();
    let (human, human2) = (s.human.clone(), s.human2.clone());
    s.bind(&human, "did:me:alice");
    s.bind(&human2, "did:me:bob");
    let reg = |a: NewAgent| ExecuteMsg::RegisterAgents { agents: vec![a] };

    // missing (empty) signature
    let mut a = s.new_agent(0, &["pay"], 0);
    a.sig = String::new();
    assert_eq!(s.exec(&human, &reg(a), &[]).unwrap_err(), ContractError::InvalidSignature);

    // signed by a different key
    let mut a = s.new_agent(0, &["pay"], 0);
    a.sig = s.reg_sig(&agent_key(1), &human, &a.agent_pubkey);
    assert_eq!(s.exec(&human, &reg(a), &[]).unwrap_err(), ContractError::InvalidSignature);

    // a proof made for another owner cannot be replayed (front-running / squatting)
    let for_human = s.new_agent_for(&human, 0, &["pay"], 0);
    assert_eq!(s.exec(&human2, &reg(for_human.clone()), &[]).unwrap_err(), ContractError::InvalidSignature);

    // a proof for another chain does not verify either
    let mut a = s.new_agent(0, &["pay"], 0);
    a.sig = sign(&agent_key(0), &register_payload("other-chain", s.contract.as_str(), human.as_str(), &a.agent_pubkey));
    assert_eq!(s.exec(&human, &reg(a), &[]).unwrap_err(), ContractError::InvalidSignature);

    // one bad proof fails the whole batch
    let mut bad = s.new_agent(1, &["pay"], 0);
    bad.sig = "00".repeat(64);
    let agents = vec![s.new_agent(2, &["pay"], 0), bad];
    assert_eq!(s.exec(&human, &ExecuteMsg::RegisterAgents { agents }, &[]).unwrap_err(), ContractError::InvalidSignature);
    assert_eq!(s.principal(&human).unwrap().agent_count, 0);

    // the field is required in the JSON message
    let raw = serde_json::json!({ "register_agents": { "agents": [{
        "agent_pubkey": pubkey_hex(&agent_key(0)), "label": "x", "scopes": ["pay"], "daily_spend_cap": "0", "expiry": s.now() + DAY
    }]}});
    let err = s.app.execute_contract(human.clone(), s.contract.clone(), &raw, &[]).unwrap_err();
    assert!(format!("{err:?}").contains("sig"), "{err:?}");

    // the genuine proof works
    s.exec(&human, &reg(for_human), &[]).unwrap();
    assert!(s.agent(0).valid);
}

#[test]
fn expiries_are_bounded_without_panicking() {
    let mut s = funded_suite(1, 10_000, 100_000);
    let (human, relayer, merchant) = (s.human.clone(), s.relayer.clone(), s.merchant.clone());
    let now = s.now();

    // bind: a far-future expiry is outside the attestation window
    let msg = s.bind_msg_with(&s.attestor.clone(), &human, "did:me:alice", u64::MAX);
    assert_eq!(s.exec(&human, &msg, &[]).unwrap_err(), ContractError::AttestationExpired);

    // register
    for bad in [u64::MAX, u64::MAX / 1_000_000_000 + 1, now + 365 * DAY + 1, now] {
        let mut a = s.new_agent(1, &["pay"], 0);
        a.expiry = bad;
        assert_eq!(s.exec(&human, &ExecuteMsg::RegisterAgents { agents: vec![a] }, &[]).unwrap_err(), ContractError::field("expiry"), "{bad}");
    }
    let mut a = s.new_agent(1, &["pay"], 0);
    a.expiry = now + 365 * DAY;
    s.exec(&human, &ExecuteMsg::RegisterAgents { agents: vec![a] }, &[]).unwrap();

    // UpdateAgent
    let pk0 = pubkey_hex(&agent_key(0));
    let upd = |e: u64| ExecuteMsg::UpdateAgent { agent_pubkey: pk0.clone(), scopes: None, daily_spend_cap: None, expiry: Some(e), label: None };
    for bad in [u64::MAX, now + 365 * DAY + 1, now, now - 1] {
        assert_eq!(s.exec(&human, &upd(bad), &[]).unwrap_err(), ContractError::field("expiry"), "{bad}");
    }
    s.exec(&human, &upd(now + 10 * DAY), &[]).unwrap();
    assert_eq!(s.agent(0).expiry, now + 10 * DAY);

    // pay intent
    for bad in [u64::MAX, now + DAY + 1] {
        let mut pay = s.pay_msg(0, &merchant, 1_000, 1);
        if let ExecuteMsg::PaySigned { expiry, sig, agent_pubkey, to, amount, nonce } = &mut pay {
            *expiry = bad;
            let payload = pay_payload(&s.chain_id(), s.contract.as_str(), agent_pubkey, to, &amount.to_string(), *nonce, bad);
            *sig = sign(&agent_key(0), &payload);
        }
        assert_eq!(s.exec(&relayer, &pay, &[]).unwrap_err(), ContractError::field("expiry"), "{bad}");
    }
    let msg = s.pay_msg(0, &merchant, 1_000, 1);
    s.exec(&relayer, &msg, &[]).unwrap();
}

#[test]
fn per_agent_cap_resets_at_the_utc_day_boundary_and_spend_is_pruned() {
    let mut s = funded_suite(2, 3_000, 100_000);
    let (relayer, merchant, human) = (s.relayer.clone(), s.merchant.clone(), s.human.clone());
    // move to 10 s before UTC midnight
    let to_midnight = DAY - s.now() % DAY;
    s.advance(to_midnight - 10);
    let day0 = s.now() / DAY;
    let spend = |s: &Suite, i: usize, day: Option<u64>| -> AgentSpendResponse { s.q(&QueryMsg::AgentSpend { agent_pubkey: pubkey_hex(&agent_key(i)), day }) };

    let m = s.pay_msg(0, &merchant, 2_000, 1);
    s.exec(&relayer, &m, &[]).unwrap();
    let m = s.pay_msg(1, &merchant, 500, 1);
    s.exec(&relayer, &m, &[]).unwrap();
    let a: AgentSpendResponse = s.q(&QueryMsg::AgentSpend { agent_pubkey: pubkey_hex(&agent_key(0)).to_uppercase(), day: None });
    assert_eq!((a.spent, a.cap, a.day), (Uint128::new(2_000), Uint128::new(3_000), day0));
    assert_eq!(a.owner, human.to_string());
    let m = s.pay_msg(0, &merchant, 1_001, 2);
    assert_eq!(s.exec(&relayer, &m, &[]).unwrap_err(), ContractError::AgentCapExceeded);

    // one second before midnight: still capped; just after: a fresh day
    s.advance(9);
    let m = s.pay_msg(0, &merchant, 1_001, 2);
    assert_eq!(s.exec(&relayer, &m, &[]).unwrap_err(), ContractError::AgentCapExceeded);
    s.advance(2);
    assert_eq!(s.now() / DAY, day0 + 1);
    let m = s.pay_msg(0, &merchant, 3_000, 2);
    s.exec(&relayer, &m, &[]).unwrap();
    let a = spend(&s, 0, None);
    assert_eq!((a.spent, a.day), (Uint128::new(3_000), day0 + 1));
    let m = s.pay_msg(0, &merchant, 1, 3);
    assert_eq!(s.exec(&relayer, &m, &[]).unwrap_err(), ContractError::AgentCapExceeded);

    // yesterday's per-agent and per-human entries were pruned on the first write today
    assert_eq!(spend(&s, 0, Some(day0)).spent, Uint128::zero());
    let old_human: SpendResponse = s.q(&QueryMsg::Spend { owner: human.to_string(), day: Some(day0) });
    assert_eq!(old_human.human_spent, Uint128::zero());
    let today: SpendResponse = s.q(&QueryMsg::Spend { owner: human.to_string(), day: None });
    assert_eq!(today.human_spent, Uint128::new(3_000));
    // agent 1 has not paid today, so its day-0 entry is still there
    assert_eq!(spend(&s, 1, Some(day0)).spent, Uint128::new(500));

    let missing = s.app.wrap().query_wasm_smart::<AgentSpendResponse>(s.contract.clone(), &QueryMsg::AgentSpend { agent_pubkey: pubkey_hex(&key(3)), day: None });
    assert!(missing.is_err());
}

#[test]
fn human_cap_defaults_to_zero() {
    let mut s = Suite::new();
    let (human, relayer, merchant) = (s.human.clone(), s.relayer.clone(), s.merchant.clone());
    s.bind(&human, "did:me:alice");
    s.register(&human, 0..1, &["pay"], 10_000);
    s.exec(&human, &ExecuteMsg::Deposit {}, &coins(10_000, DENOM)).unwrap();
    // safe default: nothing can be spent until the human sets a cap
    let m = s.pay_msg(0, &merchant, 1, 1);
    assert_eq!(s.exec(&relayer, &m, &[]).unwrap_err(), ContractError::HumanCapExceeded);
    s.exec(&human, &ExecuteMsg::SetHumanCap { daily_cap: Uint128::new(1) }, &[]).unwrap();
    s.exec(&relayer, &m, &[]).unwrap();
}

#[test]
fn update_config_is_validated_and_epoch_secs_is_immutable() {
    let mut s = Suite::new();
    let admin = s.admin.clone();
    let cfg = |ttl: Option<u64>, max: Option<u32>| ExecuteMsg::UpdateConfig { attestor_pubkey: None, bind_ttl_max_secs: ttl, max_agents_per_principal: max };
    assert_eq!(s.exec(&admin, &cfg(Some(0), None), &[]).unwrap_err(), ContractError::field("bind_ttl_max_secs"));
    assert_eq!(s.exec(&admin, &cfg(Some(7 * DAY + 1), None), &[]).unwrap_err(), ContractError::field("bind_ttl_max_secs"));
    assert_eq!(s.exec(&admin, &cfg(None, Some(0)), &[]).unwrap_err(), ContractError::field("max_agents_per_principal"));
    assert_eq!(s.exec(&admin, &cfg(None, Some(1_001)), &[]).unwrap_err(), ContractError::field("max_agents_per_principal"));
    let bad_pk = ExecuteMsg::UpdateConfig { attestor_pubkey: Some(Binary::from(vec![0x04; 33])), bind_ttl_max_secs: None, max_agents_per_principal: None };
    assert_eq!(s.exec(&admin, &bad_pk, &[]).unwrap_err(), ContractError::InvalidPubkey);
    let res = s.exec(&admin, &cfg(Some(DAY), Some(1_000)), &[]).unwrap();
    assert_eq!(attr(&res, "wasm-config", "bind_ttl_max_secs"), Some(DAY.to_string()));
    let c: pentos::state::Config = s.q(&QueryMsg::Config {});
    assert_eq!((c.bind_ttl_max_secs, c.max_agents_per_principal, c.epoch_secs), (DAY, 1_000, 600));

    // epoch_secs is no longer accepted by UpdateConfig
    let raw = serde_json::json!({ "update_config": { "epoch_secs": 60 } });
    assert!(s.app.execute_contract(admin.clone(), s.contract.clone(), &raw, &[]).is_err());
    let c: pentos::state::Config = s.q(&QueryMsg::Config {});
    assert_eq!(c.epoch_secs, 600);

    // instantiate applies the same bounds
    let code_id = s.app.store_code(pentos_contract());
    let base = InstantiateMsg {
        admin: admin.to_string(),
        attestor_pubkey: Binary::from(pubkey_bytes(&key(1))),
        denom: DENOM.into(),
        epoch_secs: 600,
        bind_ttl_max_secs: 7 * DAY,
        max_agents_per_principal: 100,
    };
    let bad = [
        InstantiateMsg { bind_ttl_max_secs: 7 * DAY + 1, ..base.clone() },
        InstantiateMsg { bind_ttl_max_secs: 0, ..base.clone() },
        InstantiateMsg { max_agents_per_principal: 0, ..base.clone() },
        InstantiateMsg { max_agents_per_principal: 1_001, ..base.clone() },
        InstantiateMsg { epoch_secs: 0, ..base.clone() },
    ];
    for m in &bad {
        assert!(s.app.instantiate_contract(code_id, admin.clone(), m, &[], "p", None).is_err(), "{m:?}");
    }
    s.app.instantiate_contract(code_id, admin.clone(), &base, &[], "p", None).unwrap();
}

#[test]
fn admin_transfer_takes_two_steps() {
    let mut s = Suite::new();
    let (admin, human, human2) = (s.admin.clone(), s.human.clone(), s.human2.clone());
    let pending = |s: &Suite| -> Option<String> { s.q(&QueryMsg::PendingAdmin {}) };
    let propose = |a: &Addr| ExecuteMsg::ProposeAdmin { new_admin: a.to_string() };

    assert!(pending(&s).is_none());
    assert_eq!(s.exec(&human, &propose(&human), &[]).unwrap_err(), ContractError::Unauthorized);
    assert_eq!(s.exec(&human, &ExecuteMsg::AcceptAdmin {}, &[]).unwrap_err(), ContractError::Unauthorized);
    assert!(s.exec(&admin, &ExecuteMsg::ProposeAdmin { new_admin: String::new() }, &[]).is_err());

    let res = s.exec(&admin, &propose(&human), &[]).unwrap();
    assert_eq!(attr(&res, "wasm-admin_propose", "pending_admin").as_deref(), Some(human.as_str()));
    assert_eq!(pending(&s).as_deref(), Some(human.as_str()));
    // proposing does not hand anything over yet
    let c: pentos::state::Config = s.q(&QueryMsg::Config {});
    assert_eq!(c.admin, admin);
    assert_eq!(s.exec(&human2, &ExecuteMsg::AcceptAdmin {}, &[]).unwrap_err(), ContractError::Unauthorized);

    // a new proposal replaces the old one
    s.exec(&admin, &propose(&human2), &[]).unwrap();
    assert_eq!(s.exec(&human, &ExecuteMsg::AcceptAdmin {}, &[]).unwrap_err(), ContractError::Unauthorized);
    let res = s.exec(&human2, &ExecuteMsg::AcceptAdmin {}, &[]).unwrap();
    assert_eq!(attr(&res, "wasm-admin_accept", "previous_admin").as_deref(), Some(admin.as_str()));
    let c: pentos::state::Config = s.q(&QueryMsg::Config {});
    assert_eq!(c.admin, human2);
    assert!(pending(&s).is_none());
    assert_eq!(s.exec(&human2, &ExecuteMsg::AcceptAdmin {}, &[]).unwrap_err(), ContractError::Unauthorized);

    // the powers moved with it
    let cfg = ExecuteMsg::UpdateConfig { attestor_pubkey: None, bind_ttl_max_secs: Some(DAY), max_agents_per_principal: None };
    assert_eq!(s.exec(&admin, &cfg, &[]).unwrap_err(), ContractError::Unauthorized);
    s.exec(&human2, &cfg, &[]).unwrap();
}

#[test]
fn migrate_same_contract_upgrades_in_place() {
    let mut s = Suite::new();
    let (admin, human) = (s.admin.clone(), s.human.clone());
    s.bind(&human, "did:me:alice");
    let code_id = s.app.store_code(pentos_contract());
    let contract = s.contract.clone();
    let res = s.app.migrate_contract(admin, contract, &pentos::msg::MigrateMsg {}, code_id).unwrap();
    let wasm = res.events.iter().find(|e| e.ty == "wasm").unwrap();
    assert!(wasm.attributes.iter().any(|a| a.key == "to_version" && a.value == env!("CARGO_PKG_VERSION")));
    assert!(s.principal(&human).unwrap().bound);
}

#[test]
fn migrate_refuses_foreign_state_and_downgrades() {
    use cosmwasm_std::testing::{mock_dependencies, mock_env};
    let mut deps = mock_dependencies();
    cw2::set_contract_version(&mut deps.storage, "crates.io:other", "0.1.0").unwrap();
    assert!(matches!(migrate(deps.as_mut(), mock_env(), pentos::msg::MigrateMsg {}).unwrap_err(), ContractError::InvalidMigration { .. }));

    cw2::set_contract_version(&mut deps.storage, "crates.io:pentos", "99.0.0").unwrap();
    assert!(matches!(migrate(deps.as_mut(), mock_env(), pentos::msg::MigrateMsg {}).unwrap_err(), ContractError::InvalidMigration { .. }));

    // from the first deployed version: fine, and recorded
    cw2::set_contract_version(&mut deps.storage, "crates.io:pentos", "0.1.0").unwrap();
    migrate(deps.as_mut(), mock_env(), pentos::msg::MigrateMsg {}).unwrap();
    assert_eq!(cw2::get_contract_version(&deps.storage).unwrap().version, env!("CARGO_PKG_VERSION"));
    // re-running at the same version is fine
    migrate(deps.as_mut(), mock_env(), pentos::msg::MigrateMsg {}).unwrap();

    // no cw2 info at all: refused
    let mut empty = mock_dependencies();
    assert!(migrate(empty.as_mut(), mock_env(), pentos::msg::MigrateMsg {}).is_err());
}

#[test]
fn principal_by_did_lowercases_and_misses_cleanly() {
    let mut s = Suite::new();
    let human = s.human.clone();
    let miss: Option<PrincipalView> = s.q(&QueryMsg::PrincipalByDid { did_hash: did_hash("did:me:alice") });
    assert!(miss.is_none());
    s.bind(&human, "did:me:alice");
    let upper: Option<PrincipalView> = s.q(&QueryMsg::PrincipalByDid { did_hash: did_hash("did:me:alice").to_uppercase() });
    assert_eq!(upper.unwrap().owner, human.to_string());
    let other: Option<PrincipalView> = s.q(&QueryMsg::PrincipalByDid { did_hash: "garbage".into() });
    assert!(other.is_none());
}

#[test]
fn service_urls_must_be_https_except_on_loopback() {
    let mut s = Suite::new();
    let op = s.operator.clone();
    let reg = |id: &str, url: &str| ExecuteMsg::RegisterService { service_id: id.into(), gateway_pubkey: pubkey_hex(&key(9)), policy_hash: "ab".repeat(32), url: url.into() };
    let ok = ["https://demo.pentos.xyz", "https://x.io/a?b=c", "http://127.0.0.1", "http://127.0.0.1:3000", "http://localhost:8080/api", "http://localhost"];
    for (i, url) in ok.iter().enumerate() {
        s.exec(&op, &reg(&format!("svc-ok-{i}"), url), &[]).unwrap_or_else(|e| panic!("{url}: {e:?}"));
    }
    let bad = [
        "http://demo.pentos.xyz",
        "http://localhost.evil.com",
        "http://localhost@evil.com",
        "http://127.0.0.1.nip.io",
        "http://127.0.0.1:",
        "http://127.0.0.1:80x",
        "https://",
        "https:///path",
        "ftp://x.io",
        "x.io",
        "https://x.io/a b",
    ];
    for (i, url) in bad.iter().enumerate() {
        assert_eq!(s.exec(&op, &reg(&format!("svc-bad-{i}"), url), &[]).unwrap_err(), ContractError::field("url"), "{url}");
    }
    // UpdatePolicy applies the same rule
    let upd = ExecuteMsg::UpdatePolicy { service_id: "svc-ok-0".into(), policy_hash: "cd".repeat(32), gateway_pubkey: None, url: Some("http://example.com".into()) };
    assert_eq!(s.exec(&op, &upd, &[]).unwrap_err(), ContractError::field("url"));
}

// ---------------------------------------------------------------------------
// 0.3.0: reputation follows the DID, Unbind sticks, re-verification
// ---------------------------------------------------------------------------

/// A human whose ME ID resolves to two addresses (main + sub-account) cannot
/// wash a bad reputation by letting the binding lapse and re-binding the DID
/// from the other address.
#[test]
fn reputation_follows_the_did_across_addresses() {
    let mut s = Suite::new();
    let (human, human2) = (s.human.clone(), s.human2.clone());
    s.register_service("ticketdrop-demo");
    s.verify_service("ticketdrop-demo");

    let msg = s.bind_msg_with(&s.attestor.clone(), &human, "did:me:alice", s.now() + 60);
    s.exec(&human, &msg, &[]).unwrap();
    s.register(&human, 0..1, &["api:read"], 0);
    for _ in 0..6 {
        let m = s.bind_msg_with(&s.attestor.clone(), &human, "did:me:alice", s.now() + 2 * DAY);
        s.exec(&human, &m, &[]).unwrap();
        s.report("ticketdrop-demo", 0);
        s.advance(DAY);
    }
    s.exec(&human, &ExecuteMsg::RevokeAll {}, &[]).unwrap();
    let before = s.reputation(&human);
    assert_eq!((before.reports_against, before.revocations, before.score), (6, 1, 0));

    // lapse + grace, then the same DID from the other address
    s.advance(3 * DAY);
    let msg = s.bind_msg_with(&s.attestor.clone(), &human2, "did:me:alice", s.now() + 7 * DAY);
    s.exec(&human2, &msg, &[]).unwrap();

    let after = s.reputation(&human2);
    assert_eq!(after.reports_against, 6, "reports stay with the DID");
    assert_eq!(after.revocations, 1, "revocations stay with the DID");
    assert!(after.tenure_days >= 9, "tenure counts from the DID's first binding");
    assert_eq!(after.score, 0);
    let by_did: Option<PrincipalView> = s.q(&QueryMsg::PrincipalByDid { did_hash: did_hash("did:me:alice") });
    assert_eq!(by_did.unwrap().revocations, 1);
    // the detached address has no reputation of its own any more
    let old = s.reputation(&human);
    assert_eq!((old.bound, old.score), (false, 0));
}

/// Reports on an agent registered by an address that later lost the DID (key
/// lost, DID taken over after the grace period) still reach the DID: the agent
/// remembers it, so moving the DID to a new address cannot launder reputation.
#[test]
fn a_report_reaches_the_did_after_the_owner_is_detached() {
    let mut s = Suite::new();
    let (human, human2) = (s.human.clone(), s.human2.clone());
    s.register_service("ticketdrop-demo");
    s.verify_service("ticketdrop-demo");
    s.bind(&human, "did:me:alice"); // 7 day attestation
    s.register(&human, 0..1, &["api:read"], 0);
    s.advance(8 * DAY + 60); // lapsed, and past the 1 day grace
    let msg = s.bind_msg_with(&s.attestor.clone(), &human2, "did:me:alice", s.now() + DAY);
    s.exec(&human2, &msg, &[]).unwrap();
    let res = s.report("ticketdrop-demo", 0);
    assert!(res.events.iter().any(|e| e.attributes.iter().any(|a| a.key == "counted" && a.value == "true")));
    assert_eq!(s.reputation(&human2).reports_against, 1);
}

/// An address the admin unbound from a DID (a squatter with a leaked attestor
/// key) cannot keep striking the DID's real owner through its old agents.
#[test]
fn a_squatters_agents_do_not_strike_the_did_after_admin_unbind() {
    let mut s = Suite::new();
    let (admin, human, human2) = (s.admin.clone(), s.human.clone(), s.human2.clone());
    s.register_service("ticketdrop-demo");
    s.verify_service("ticketdrop-demo");
    s.bind(&human, "did:me:alice");
    s.register(&human, 0..1, &["api:read"], 0);
    s.exec(&admin, &ExecuteMsg::Unbind { did_hash: did_hash("did:me:alice") }, &[]).unwrap();
    let msg = s.bind_msg_with(&s.attestor.clone(), &human2, "did:me:alice", s.now() + DAY);
    s.exec(&human2, &msg, &[]).unwrap();
    let res = s.report("ticketdrop-demo", 0);
    assert!(res.events.iter().any(|e| e.attributes.iter().any(|a| a.key == "counted" && a.value == "false")));
    assert_eq!(s.reputation(&human2).reports_against, 0);
}

/// Letting the attestation lapse does not make revoking a live agent free.
#[test]
fn revoking_while_the_attestation_lapsed_still_counts() {
    let mut s = Suite::new();
    let human = s.human.clone();
    s.bind(&human, "did:me:alice"); // 7 days
    s.register(&human, 0..1, &["api:read"], 0);
    s.advance(8 * DAY);
    let pk = pubkey_hex(&agent_key(0));
    let res = s.exec(&human, &ExecuteMsg::RevokeAgent { agent_pubkey: pk }, &[]).unwrap();
    assert!(res.events.iter().any(|e| e.attributes.iter().any(|a| a.key == "counted" && a.value == "true")));
    assert_eq!(s.reputation(&human).revocations, 1);
}

/// A payment to the contract's own address would strand the coins: refused.
#[test]
fn paying_the_contract_itself_is_refused() {
    let mut s = funded_suite(1, 10_000, 1_000_000);
    let relayer = s.relayer.clone();
    let contract = s.contract.clone();
    let msg = s.pay_msg(0, &contract, 1_000, 1);
    assert_eq!(s.exec(&relayer, &msg, &[]).unwrap_err(), ContractError::InvalidField { field: "to".into() });
}

/// The address the admin unbound cannot get the DID back by replaying its
/// still-valid attestation.
#[test]
fn admin_unbind_cannot_be_undone_by_replaying_the_attestation() {
    let mut s = Suite::new();
    let (admin, human, human2) = (s.admin.clone(), s.human.clone(), s.human2.clone());
    let msg = s.bind_msg_with(&s.attestor.clone(), &human, "did:me:alice", s.now() + 7 * DAY);
    s.exec(&human, &msg, &[]).unwrap();
    s.exec(&admin, &ExecuteMsg::Unbind { did_hash: did_hash("did:me:alice") }, &[]).unwrap();
    assert_eq!(s.exec(&human, &msg, &[]).unwrap_err(), ContractError::DidUnbound);
    let fresh = s.bind_msg_with(&s.attestor.clone(), &human, "did:me:alice", s.now() + DAY);
    assert_eq!(s.exec(&human, &fresh, &[]).unwrap_err(), ContractError::DidUnbound);
    // the rightful human binds from their own address
    let other = s.bind_msg_with(&s.attestor.clone(), &human2, "did:me:alice", s.now() + DAY);
    s.exec(&human2, &other, &[]).unwrap();
    assert_eq!(s.principal(&human2).unwrap().did_hash, did_hash("did:me:alice"));
}

/// A verified service that swaps its gateway key or URL is unverified until
/// the admin checks it again, so its reports stop counting.
#[test]
fn a_new_gateway_key_or_url_needs_reverification() {
    let mut s = Suite::new();
    let human = s.human.clone();
    let op = s.operator.clone();
    s.bind(&human, "did:me:alice");
    s.register(&human, 0..1, &["api:read"], 0);
    s.register_service("ticketdrop-demo");
    s.verify_service("ticketdrop-demo");
    let svc = |s: &Suite| -> pentos::state::Service {
        s.q::<Option<pentos::state::Service>>(&QueryMsg::Service { service_id: "ticketdrop-demo".into() }).unwrap()
    };

    // a new policy alone keeps the verification
    let same = ExecuteMsg::UpdatePolicy { service_id: "ticketdrop-demo".into(), policy_hash: "01".repeat(32), gateway_pubkey: Some(pubkey_hex(&key(9))), url: Some("https://demo.pentos.xyz".into()) };
    s.exec(&op, &same, &[]).unwrap();
    assert!(svc(&s).verified);

    let new_key = ExecuteMsg::UpdatePolicy { service_id: "ticketdrop-demo".into(), policy_hash: "02".repeat(32), gateway_pubkey: Some(pubkey_hex(&key(7))), url: None };
    s.exec(&op, &new_key, &[]).unwrap();
    assert!(!svc(&s).verified);
    let res = s.report("ticketdrop-demo", 0);
    assert!(res.events.iter().any(|e| e.attributes.iter().any(|a| a.key == "counted" && a.value == "false")));
    assert_eq!(s.reputation(&human).reports_against, 0);

    s.verify_service("ticketdrop-demo");
    let new_url = ExecuteMsg::UpdatePolicy { service_id: "ticketdrop-demo".into(), policy_hash: "03".repeat(32), gateway_pubkey: None, url: Some("https://evil.example".into()) };
    s.exec(&op, &new_url, &[]).unwrap();
    assert!(!svc(&s).verified);
}

/// State from before 0.3.0 has no per-DID record (migrate does not rebuild
/// them). The kill switch must still work, and the address's history carries.
#[test]
fn a_missing_did_record_never_blocks_revoke_all() {
    let mut s = Suite::new();
    let human = s.human.clone();
    s.bind(&human, "did:me:alice");
    s.register(&human, 0..2, &["api:read"], 0);
    s.exec(&human, &ExecuteMsg::RevokeAll {}, &[]).unwrap(); // 1 revocation
    {
        // cw-multi-test 0.20 keeps contract state under b"wasm" / b"contract_data/<addr>"
        let ns = [b"contract_data/".as_slice(), s.contract.as_bytes()].concat();
        let mut st = Prefixed::new(s.app.storage_mut(), &[b"wasm", &ns]);
        assert!(pentos::state::DID_REP.has(&st, &did_hash("did:me:alice")), "found the record");
        pentos::state::DID_REP.remove(&mut st, &did_hash("did:me:alice"));
        assert!(!pentos::state::DID_REP.has(&st, &did_hash("did:me:alice")));
    }
    assert_eq!(s.reputation(&human).revocations, 1, "built from the address's facts");
    s.exec(&human, &ExecuteMsg::RevokeAll {}, &[]).unwrap();
    assert_eq!(s.reputation(&human).revocations, 2);
    assert_eq!(s.principal(&human).unwrap().revocations, 2);
}

// ---------------------------------------------------------------------------
// 0.4.0 admin tools: VoidReport, AllowRebind, pinned VerifyService
// ---------------------------------------------------------------------------

fn stored_report(s: &Suite, id: u64) -> pentos::state::Report {
    s.q::<Option<pentos::state::Report>>(&QueryMsg::Report { id }).unwrap()
}

fn reported_suite() -> Suite {
    let mut s = Suite::new();
    let human = s.human.clone();
    s.register_service("ticketdrop-demo");
    s.verify_service("ticketdrop-demo");
    s.bind(&human, "did:me:alice");
    s.register(&human, 0..2, &["api:read"], 0);
    s
}

#[test]
fn void_report_gives_back_a_counted_strike() {
    let mut s = reported_suite();
    let (admin, human) = (s.admin.clone(), s.human.clone());
    let res = s.report("ticketdrop-demo", 0);
    assert_eq!(attr(&res, "wasm-report", "counted").as_deref(), Some("true"));
    assert_eq!(s.reputation(&human).reports_against, 1);
    let r = stored_report(&s, 1);
    assert_eq!((r.did_hash.as_str(), r.counted, r.voided), (did_hash("did:me:alice").as_str(), Some(true), false));

    let res = s.exec(&admin, &ExecuteMsg::VoidReport { id: 1 }, &[]).unwrap();
    assert_eq!(attr(&res, "wasm-report_void", "id").as_deref(), Some("1"));
    assert_eq!(attr(&res, "wasm-report_void", "uncounted").as_deref(), Some("true"));
    assert_eq!(s.reputation(&human).reports_against, 0);
    assert!(stored_report(&s, 1).voided);

    // once only
    assert_eq!(s.exec(&admin, &ExecuteMsg::VoidReport { id: 1 }, &[]).unwrap_err(), ContractError::ReportVoided);
    assert_eq!(s.reputation(&human).reports_against, 0);
    // a later, genuine report that day counts again
    let res = s.report("ticketdrop-demo", 1);
    assert_eq!(attr(&res, "wasm-report", "counted").as_deref(), Some("true"));
    assert_eq!(s.reputation(&human).reports_against, 1);
}

#[test]
fn void_report_is_admin_only_and_needs_a_real_id() {
    let mut s = reported_suite();
    let (admin, op, human) = (s.admin.clone(), s.operator.clone(), s.human.clone());
    s.report("ticketdrop-demo", 0);
    assert_eq!(s.exec(&op, &ExecuteMsg::VoidReport { id: 1 }, &[]).unwrap_err(), ContractError::Unauthorized);
    assert_eq!(s.exec(&human, &ExecuteMsg::VoidReport { id: 1 }, &[]).unwrap_err(), ContractError::Unauthorized);
    assert_eq!(s.exec(&admin, &ExecuteMsg::VoidReport { id: 2 }, &[]).unwrap_err(), ContractError::ReportNotFound);
    assert_eq!(s.exec(&admin, &ExecuteMsg::VoidReport { id: 0 }, &[]).unwrap_err(), ContractError::ReportNotFound);
    assert_eq!(s.reputation(&human).reports_against, 1);
    assert!(s.q::<Option<pentos::state::Report>>(&QueryMsg::Report { id: 9 }).is_none());
}

#[test]
fn voiding_an_uncounted_report_changes_no_reputation() {
    let mut s = reported_suite();
    let (admin, human) = (s.admin.clone(), s.human.clone());
    s.report("ticketdrop-demo", 0); // counted
    let res = s.report("ticketdrop-demo", 1); // same (service, DID, day): not counted
    assert_eq!(attr(&res, "wasm-report", "counted").as_deref(), Some("false"));
    let res = s.exec(&admin, &ExecuteMsg::VoidReport { id: 2 }, &[]).unwrap();
    assert_eq!(attr(&res, "wasm-report_void", "uncounted").as_deref(), Some("false"));
    assert_eq!(s.reputation(&human).reports_against, 1, "the counted one still stands");
    assert!(stored_report(&s, 2).voided);
    // and voiding the counted one afterwards gives back exactly one strike
    s.exec(&admin, &ExecuteMsg::VoidReport { id: 1 }, &[]).unwrap();
    assert_eq!(s.reputation(&human).reports_against, 0);

    // a report from an unverified service never counted either
    let op = s.operator.clone();
    s.exec(
        &op,
        &ExecuteMsg::RegisterService {
            service_id: "unverified".into(),
            gateway_pubkey: pubkey_hex(&key(9)),
            policy_hash: "ab".repeat(32),
            url: "https://other.example".into(),
        },
        &[],
    )
    .unwrap();
    s.report("unverified", 0);
    let res = s.exec(&admin, &ExecuteMsg::VoidReport { id: 3 }, &[]).unwrap();
    assert_eq!(attr(&res, "wasm-report_void", "uncounted").as_deref(), Some("false"));
    assert_eq!(s.reputation(&human).reports_against, 0);
}

/// Reports filed by 0.3.x have no `did_hash` / `counted`: VoidReport works it
/// out from the strike record, and never gives back the same strike twice.
#[test]
fn void_report_handles_reports_filed_before_0_4_0() {
    let mut s = reported_suite();
    let (admin, human) = (s.admin.clone(), s.human.clone());
    s.report("ticketdrop-demo", 0); // counted
    s.report("ticketdrop-demo", 1); // not counted
    {
        let ns = [b"contract_data/".as_slice(), s.contract.as_bytes()].concat();
        let mut st = Prefixed::new(s.app.storage_mut(), &[b"wasm", &ns]);
        for id in [1u64, 2] {
            let mut r = pentos::state::REPORTS.load(&st, id).unwrap();
            r.did_hash = String::new();
            r.counted = None;
            pentos::state::REPORTS.save(&mut st, id, &r).unwrap();
        }
    }
    assert_eq!(s.reputation(&human).reports_against, 1);
    // void the uncounted one first: the strike exists, so it is given back once
    let res = s.exec(&admin, &ExecuteMsg::VoidReport { id: 2 }, &[]).unwrap();
    assert_eq!(attr(&res, "wasm-report_void", "uncounted").as_deref(), Some("true"));
    assert_eq!(s.reputation(&human).reports_against, 0);
    assert_eq!(stored_report(&s, 2).did_hash, did_hash("did:me:alice"));
    // the other report of that key finds no strike left: nothing twice
    let res = s.exec(&admin, &ExecuteMsg::VoidReport { id: 1 }, &[]).unwrap();
    assert_eq!(attr(&res, "wasm-report_void", "uncounted").as_deref(), Some("false"));
    assert_eq!(s.reputation(&human).reports_against, 0);
}

#[test]
fn allow_rebind_lifts_the_unbind_ban() {
    let mut s = Suite::new();
    let (admin, human, op) = (s.admin.clone(), s.human.clone(), s.operator.clone());
    s.bind(&human, "did:me:alice");
    let did = did_hash("did:me:alice");
    s.exec(&admin, &ExecuteMsg::Unbind { did_hash: did.clone() }, &[]).unwrap();
    let fresh = s.bind_msg_with(&s.attestor.clone(), &human, "did:me:alice", s.now() + DAY);
    assert_eq!(s.exec(&human, &fresh, &[]).unwrap_err(), ContractError::DidUnbound);

    let allow = ExecuteMsg::AllowRebind { did_hash: did.to_uppercase(), addr: human.to_string() };
    assert_eq!(s.exec(&op, &allow, &[]).unwrap_err(), ContractError::Unauthorized);
    assert_eq!(s.exec(&human, &allow, &[]).unwrap_err(), ContractError::Unauthorized);
    let res = s.exec(&admin, &allow, &[]).unwrap();
    assert_eq!(attr(&res, "wasm-rebind_allowed", "did_hash"), Some(did.clone()));
    assert_eq!(attr(&res, "wasm-rebind_allowed", "addr"), Some(human.to_string()));
    // twice: nothing left to lift
    assert_eq!(s.exec(&admin, &allow, &[]).unwrap_err(), ContractError::NotUnbound);

    s.exec(&human, &fresh, &[]).unwrap();
    let p = s.principal(&human).unwrap();
    assert!(p.bound);
    assert_eq!(p.did_hash, did);
}

#[test]
fn allow_rebind_refuses_addresses_that_were_never_unbound() {
    let mut s = Suite::new();
    let (admin, human, human2) = (s.admin.clone(), s.human.clone(), s.human2.clone());
    s.bind(&human, "did:me:alice");
    let did = did_hash("did:me:alice");
    let never = ExecuteMsg::AllowRebind { did_hash: did.clone(), addr: human.to_string() };
    assert_eq!(s.exec(&admin, &never, &[]).unwrap_err(), ContractError::NotUnbound);
    s.exec(&admin, &ExecuteMsg::Unbind { did_hash: did.clone() }, &[]).unwrap();
    // the ban is per (DID, address): another address has nothing to lift
    let other = ExecuteMsg::AllowRebind { did_hash: did.clone(), addr: human2.to_string() };
    assert_eq!(s.exec(&admin, &other, &[]).unwrap_err(), ContractError::NotUnbound);
    let bad = ExecuteMsg::AllowRebind { did_hash: "zz".into(), addr: human.to_string() };
    assert_eq!(s.exec(&admin, &bad, &[]).unwrap_err(), ContractError::InvalidField { field: "did_hash".into() });
    let bad_addr = ExecuteMsg::AllowRebind { did_hash: did, addr: "not-an-address".into() };
    let err = s.exec(&admin, &bad_addr, &[]).unwrap_err();
    // a bad address never lifts anything (the mock API accepts any string, a chain refuses it)
    assert!(matches!(err, ContractError::Std(_) | ContractError::NotUnbound), "{err:?}");
}

fn pinned(gw: Option<String>, url: Option<&str>, policy: Option<String>) -> ExecuteMsg {
    ExecuteMsg::VerifyService {
        service_id: "ticketdrop-demo".into(),
        verified: true,
        expect_gateway_pubkey: gw,
        expect_url: url.map(str::to_string),
        expect_policy_hash: policy,
    }
}

fn service_verified(s: &Suite) -> bool {
    s.q::<Option<pentos::state::Service>>(&QueryMsg::Service { service_id: "ticketdrop-demo".into() }).unwrap().verified
}

#[test]
fn pinned_verify_service_refuses_a_changed_service() {
    let mut s = Suite::new();
    let admin = s.admin.clone();
    s.register_service("ticketdrop-demo");
    let (gw, url, policy) = (pubkey_hex(&key(9)), "https://demo.pentos.xyz", "ab".repeat(32));

    let wrong_gw = pinned(Some(pubkey_hex(&key(8))), Some(url), Some(policy.clone()));
    assert_eq!(s.exec(&admin, &wrong_gw, &[]).unwrap_err(), ContractError::ServiceChanged { field: "gateway_pubkey".into() });
    let wrong_url = pinned(Some(gw.clone()), Some("https://demo.pentos.xyz/"), Some(policy.clone()));
    assert_eq!(s.exec(&admin, &wrong_url, &[]).unwrap_err(), ContractError::ServiceChanged { field: "url".into() });
    let wrong_policy = pinned(Some(gw.clone()), Some(url), Some("cd".repeat(32)));
    assert_eq!(s.exec(&admin, &wrong_policy, &[]).unwrap_err(), ContractError::ServiceChanged { field: "policy_hash".into() });
    assert!(!service_verified(&s));

    // each pin alone is checked
    assert!(s.exec(&admin, &pinned(None, Some("https://x.example"), None), &[]).is_err());
    assert!(s.exec(&admin, &pinned(None, None, Some("00".repeat(32))), &[]).is_err());
    assert!(!service_verified(&s));

    // non-admin, even with matching pins
    let op = s.operator.clone();
    let good = pinned(Some(gw.to_uppercase()), Some(url), Some(policy.to_uppercase()));
    assert_eq!(s.exec(&op, &good, &[]).unwrap_err(), ContractError::Unauthorized);

    // matching pins (hex compared case-insensitively) verify
    let res = s.exec(&admin, &good, &[]).unwrap();
    assert_eq!(attr(&res, "wasm-service_verify", "pinned").as_deref(), Some("true"));
    assert!(service_verified(&s));
}

/// The front-run the pins stop: the operator swaps the URL after the admin
/// checked the service, before the admin's VerifyService lands.
#[test]
fn pinned_verify_service_stops_a_front_run() {
    let mut s = Suite::new();
    let (admin, op) = (s.admin.clone(), s.operator.clone());
    s.register_service("ticketdrop-demo");
    let seen = pinned(Some(pubkey_hex(&key(9))), Some("https://demo.pentos.xyz"), Some("ab".repeat(32)));
    let swap = ExecuteMsg::UpdatePolicy {
        service_id: "ticketdrop-demo".into(),
        policy_hash: "ab".repeat(32),
        gateway_pubkey: None,
        url: Some("https://evil.example".into()),
    };
    s.exec(&op, &swap, &[]).unwrap();
    assert_eq!(s.exec(&admin, &seen, &[]).unwrap_err(), ContractError::ServiceChanged { field: "url".into() });
    assert!(!service_verified(&s));
    // without pins (0.3.x callers) the old behaviour is unchanged
    let res = s.exec(&admin, &pinned(None, None, None), &[]).unwrap();
    assert_eq!(attr(&res, "wasm-service_verify", "pinned").as_deref(), Some("false"));
    assert!(service_verified(&s));
}

/// 0.3.x VerifyService JSON (no expect_* keys) still parses, and 0.3.x
/// reports in storage still load.
#[test]
fn verify_service_json_without_pins_still_parses() {
    let msg: ExecuteMsg = cosmwasm_std::from_json(br#"{"verify_service":{"service_id":"x","verified":true}}"#).unwrap();
    assert_eq!(
        msg,
        ExecuteMsg::VerifyService { service_id: "x".into(), verified: true, expect_gateway_pubkey: None, expect_url: None, expect_policy_hash: None }
    );
    let r: pentos::state::Report =
        cosmwasm_std::from_json(br#"{"service_id":"s","agent":"a","owner":"o","evidence_hash":"e","at":"0"}"#).unwrap();
    assert_eq!((r.did_hash.as_str(), r.counted, r.voided), ("", None, false));
}

/// Length-prefixed multilevel namespace, as cosmwasm's PrefixedStorage builds it.
struct Prefixed<'a> {
    inner: &'a mut dyn cosmwasm_std::Storage,
    prefix: Vec<u8>,
}

impl<'a> Prefixed<'a> {
    fn new(inner: &'a mut dyn cosmwasm_std::Storage, levels: &[&[u8]]) -> Self {
        let mut prefix = Vec::new();
        for l in levels {
            prefix.extend_from_slice(&(l.len() as u16).to_be_bytes());
            prefix.extend_from_slice(l);
        }
        Self { inner, prefix }
    }
    fn key(&self, k: &[u8]) -> Vec<u8> {
        [self.prefix.as_slice(), k].concat()
    }
}

impl cosmwasm_std::Storage for Prefixed<'_> {
    fn get(&self, key: &[u8]) -> Option<Vec<u8>> {
        self.inner.get(&self.key(key))
    }
    fn range<'b>(
        &'b self,
        _start: Option<&[u8]>,
        _end: Option<&[u8]>,
        _order: cosmwasm_std::Order,
    ) -> Box<dyn Iterator<Item = cosmwasm_std::Record> + 'b> {
        unimplemented!("not needed by these tests")
    }
    fn set(&mut self, key: &[u8], value: &[u8]) {
        let k = self.key(key);
        self.inner.set(&k, value)
    }
    fn remove(&mut self, key: &[u8]) {
        let k = self.key(key);
        self.inner.remove(&k)
    }
}
