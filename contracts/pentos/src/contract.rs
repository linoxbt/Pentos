#[cfg(not(feature = "library"))]
use cosmwasm_std::entry_point;
use cosmwasm_std::{
    coins, to_json_binary, Addr, BankMsg, Binary, Deps, DepsMut, Env, Event, MessageInfo, Order,
    Response, StdError, StdResult, Timestamp, Uint128,
};
use cw2::set_contract_version;
use cw_storage_plus::Bound;
use cw_utils::must_pay;

use crate::error::ContractError;
use crate::msg::{
    AgentView, ExecuteMsg, InstantiateMsg, MigrateMsg, NewAgent, PrincipalView, QueryMsg,
    ReputationView, SpendResponse,
};
use crate::reputation;
use crate::sig::{bind_payload, pay_payload, verify};
use crate::state::{
    Agent, AgentStatus, Config, Principal, Receipt, Report, Service, AGENTS, AGENT_SPEND, CONFIG,
    DAY_SECS, DID_OWNER, HUMAN_SPEND, OWNER_AGENTS, PRINCIPALS, RECEIPTS, REPORTS,
    REPORTS_AGAINST, REPORT_SEQ, REPORT_STRIKES, SERVICES, VAULT,
};

const CONTRACT_NAME: &str = "crates.io:pentos";
const CONTRACT_VERSION: &str = env!("CARGO_PKG_VERSION");

pub const MAX_BATCH: usize = 50;
pub const MAX_PAGE: u32 = 30;
pub const DEFAULT_PAGE: u32 = 10;
pub const MAX_SCOPES: usize = 16;
pub const MAX_SCOPE_LEN: usize = 32;
pub const MAX_LABEL_LEN: usize = 32;
pub const MAX_URL_LEN: usize = 256;
pub const PAY_SCOPE: &str = "pay";

// ---------------------------------------------------------------------------
// entry points
// ---------------------------------------------------------------------------

#[cfg_attr(not(feature = "library"), entry_point)]
pub fn instantiate(
    deps: DepsMut,
    _env: Env,
    _info: MessageInfo,
    msg: InstantiateMsg,
) -> Result<Response, ContractError> {
    set_contract_version(deps.storage, CONTRACT_NAME, CONTRACT_VERSION)?;
    let admin = deps.api.addr_validate(&msg.admin)?;
    check_pubkey_bytes(msg.attestor_pubkey.as_slice())?;
    if msg.denom.is_empty() {
        return Err(ContractError::field("denom"));
    }
    if msg.epoch_secs == 0 {
        return Err(ContractError::field("epoch_secs"));
    }
    if msg.bind_ttl_max_secs == 0 {
        return Err(ContractError::field("bind_ttl_max_secs"));
    }
    let cfg = Config {
        admin,
        attestor_pubkey: msg.attestor_pubkey,
        denom: msg.denom,
        epoch_secs: msg.epoch_secs,
        bind_ttl_max_secs: msg.bind_ttl_max_secs,
        max_agents_per_principal: msg.max_agents_per_principal,
    };
    CONFIG.save(deps.storage, &cfg)?;
    REPORT_SEQ.save(deps.storage, &0)?;
    Ok(Response::new()
        .add_attribute("action", "instantiate")
        .add_attribute("admin", cfg.admin))
}

#[cfg_attr(not(feature = "library"), entry_point)]
pub fn execute(
    deps: DepsMut,
    env: Env,
    info: MessageInfo,
    msg: ExecuteMsg,
) -> Result<Response, ContractError> {
    match msg {
        ExecuteMsg::BindPrincipal {
            did_hash,
            expiry,
            attestor_sig,
        } => bind_principal(deps, env, info, did_hash, expiry, attestor_sig),
        ExecuteMsg::RefreshBinding {
            expiry,
            attestor_sig,
        } => refresh_binding(deps, env, info, expiry, attestor_sig),
        ExecuteMsg::SetHumanCap { daily_cap } => set_human_cap(deps, info, daily_cap),
        ExecuteMsg::RegisterAgents { agents } => register_agents(deps, env, info, agents),
        ExecuteMsg::UpdateAgent {
            agent_pubkey,
            scopes,
            daily_spend_cap,
            expiry,
            label,
        } => update_agent(
            deps,
            env,
            info,
            agent_pubkey,
            scopes,
            daily_spend_cap,
            expiry,
            label,
        ),
        ExecuteMsg::RevokeAgent { agent_pubkey } => revoke_agent(deps, info, agent_pubkey),
        ExecuteMsg::RevokeAll {} => revoke_all(deps, info),
        ExecuteMsg::Deposit {} => deposit(deps, info),
        ExecuteMsg::Withdraw { amount } => withdraw(deps, info, amount),
        ExecuteMsg::PaySigned {
            agent_pubkey,
            to,
            amount,
            nonce,
            expiry,
            sig,
        } => pay_signed(deps, env, agent_pubkey, to, amount, nonce, expiry, sig),
        ExecuteMsg::RegisterService {
            service_id,
            gateway_pubkey,
            policy_hash,
            url,
        } => register_service(deps, info, service_id, gateway_pubkey, policy_hash, url),
        ExecuteMsg::UpdatePolicy {
            service_id,
            policy_hash,
            gateway_pubkey,
            url,
        } => update_policy(deps, info, service_id, policy_hash, gateway_pubkey, url),
        ExecuteMsg::SubmitReceipt {
            service_id,
            epoch,
            merkle_root,
            total_units,
            humans,
        } => submit_receipt(
            deps,
            env,
            info,
            service_id,
            epoch,
            merkle_root,
            total_units,
            humans,
        ),
        ExecuteMsg::VerifyService {
            service_id,
            verified,
        } => verify_service(deps, info, service_id, verified),
        ExecuteMsg::Report {
            service_id,
            agent_pubkey,
            evidence_hash,
        } => report(deps, env, info, service_id, agent_pubkey, evidence_hash),
        ExecuteMsg::PostBond {} => post_bond(deps, info),
        ExecuteMsg::WithdrawBond { amount } => withdraw_bond(deps, info, amount),
        ExecuteMsg::UpdateConfig {
            attestor_pubkey,
            epoch_secs,
            bind_ttl_max_secs,
            max_agents_per_principal,
        } => update_config(
            deps,
            info,
            attestor_pubkey,
            epoch_secs,
            bind_ttl_max_secs,
            max_agents_per_principal,
        ),
    }
}

#[cfg_attr(not(feature = "library"), entry_point)]
pub fn migrate(deps: DepsMut, _env: Env, _msg: MigrateMsg) -> Result<Response, ContractError> {
    set_contract_version(deps.storage, CONTRACT_NAME, CONTRACT_VERSION)?;
    Ok(Response::new().add_attribute("action", "migrate"))
}

// ---------------------------------------------------------------------------
// validation helpers
// ---------------------------------------------------------------------------

fn no_pipe(s: &str) -> Result<(), ContractError> {
    if s.contains('|') {
        Err(ContractError::PipeInField)
    } else {
        Ok(())
    }
}

/// 64 lowercase hex chars (sha256 digests: did_hash, policy_hash, roots, evidence).
fn check_hex64(s: &str, field: &str) -> Result<(), ContractError> {
    no_pipe(s)?;
    if s.len() != 64 || !s.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f')) {
        return Err(ContractError::field(field));
    }
    Ok(())
}

fn check_pubkey_bytes(bytes: &[u8]) -> Result<(), ContractError> {
    if bytes.len() != 33 || !(bytes[0] == 0x02 || bytes[0] == 0x03) {
        return Err(ContractError::InvalidPubkey);
    }
    Ok(())
}

/// Parses a 33-byte compressed pubkey given as hex. Returns (lowercase hex, bytes).
fn parse_pubkey_hex(s: &str) -> Result<(String, Vec<u8>), ContractError> {
    no_pipe(s)?;
    if s.len() != 66 {
        return Err(ContractError::InvalidPubkey);
    }
    let lower = s.to_ascii_lowercase();
    let bytes = hex::decode(&lower).map_err(|_| ContractError::InvalidPubkey)?;
    check_pubkey_bytes(&bytes)?;
    Ok((lower, bytes))
}

fn check_scopes(scopes: &[String]) -> Result<(), ContractError> {
    for s in scopes {
        no_pipe(s)?;
    }
    if scopes.len() > MAX_SCOPES {
        return Err(ContractError::InvalidScope);
    }
    for s in scopes {
        if s.is_empty()
            || s.len() > MAX_SCOPE_LEN
            || !s
                .bytes()
                .all(|b| matches!(b, b'a'..=b'z' | b'0'..=b'9' | b':' | b'_' | b'-'))
        {
            return Err(ContractError::InvalidScope);
        }
    }
    Ok(())
}

fn check_label(label: &str) -> Result<(), ContractError> {
    no_pipe(label)?;
    if label.chars().count() > MAX_LABEL_LEN {
        return Err(ContractError::field("label"));
    }
    Ok(())
}

fn check_service_id(id: &str) -> Result<(), ContractError> {
    no_pipe(id)?;
    if id.len() < 3
        || id.len() > 48
        || !id
            .bytes()
            .all(|b| matches!(b, b'a'..=b'z' | b'0'..=b'9' | b'-'))
    {
        return Err(ContractError::field("service_id"));
    }
    Ok(())
}

fn check_url(url: &str) -> Result<(), ContractError> {
    no_pipe(url)?;
    if url.len() > MAX_URL_LEN || !(url.starts_with("https://") || url.starts_with("http://")) {
        return Err(ContractError::field("url"));
    }
    Ok(())
}

fn load_principal(deps: Deps, owner: &Addr) -> Result<Principal, ContractError> {
    PRINCIPALS
        .may_load(deps.storage, owner)?
        .ok_or(ContractError::NotBound)
}

fn load_service_as_operator(
    deps: Deps,
    service_id: &str,
    sender: &Addr,
) -> Result<Service, ContractError> {
    let service = SERVICES
        .may_load(deps.storage, service_id)?
        .ok_or(ContractError::ServiceNotFound)?;
    if &service.operator != sender {
        return Err(ContractError::Unauthorized);
    }
    Ok(service)
}

/// Why an agent is not usable right now, if it isn't.
pub fn invalid_reason(agent: &Agent, principal: Option<&Principal>, now: u64) -> Option<&'static str> {
    let Some(p) = principal else {
        return Some("unbound");
    };
    if agent.status == AgentStatus::Revoked {
        return Some("revoked");
    }
    if agent.epoch != p.revocation_epoch {
        return Some("epoch");
    }
    if now >= agent.expiry.seconds() {
        return Some("expired");
    }
    if now >= p.attested_until.seconds() {
        return Some("unbound");
    }
    None
}

fn check_attestation_window(cfg: &Config, now: u64, expiry: u64) -> Result<(), ContractError> {
    let max = now
        .checked_add(cfg.bind_ttl_max_secs)
        .ok_or(ContractError::AttestationExpired)?;
    if expiry <= now || expiry > max {
        return Err(ContractError::AttestationExpired);
    }
    Ok(())
}

// ---------------------------------------------------------------------------
// principals
// ---------------------------------------------------------------------------

fn bind_principal(
    deps: DepsMut,
    env: Env,
    info: MessageInfo,
    did_hash: String,
    expiry: u64,
    attestor_sig: String,
) -> Result<Response, ContractError> {
    let cfg = CONFIG.load(deps.storage)?;
    check_hex64(&did_hash, "did_hash")?;
    let now = env.block.time.seconds();
    check_attestation_window(&cfg, now, expiry)?;

    let payload = bind_payload(
        &env.block.chain_id,
        env.contract.address.as_str(),
        info.sender.as_str(),
        &did_hash,
        expiry,
    );
    verify(deps.api, &payload, &attestor_sig, cfg.attestor_pubkey.as_slice())?;

    if let Some(owner) = DID_OWNER.may_load(deps.storage, &did_hash)? {
        if owner != info.sender {
            return Err(ContractError::DidAlreadyBound);
        }
    }

    let attested_until = Timestamp::from_seconds(expiry);
    let principal = match PRINCIPALS.may_load(deps.storage, &info.sender)? {
        Some(mut p) => {
            if p.did_hash != did_hash {
                return Err(ContractError::AddressAlreadyBound);
            }
            p.attested_until = attested_until;
            p
        }
        None => Principal {
            did_hash: did_hash.clone(),
            attested_until,
            revocation_epoch: 0,
            human_daily_cap: Uint128::zero(),
            bond: Uint128::zero(),
            created_at: env.block.time,
            revocations: 0,
            agent_count: 0,
        },
    };
    PRINCIPALS.save(deps.storage, &info.sender, &principal)?;
    DID_OWNER.save(deps.storage, &did_hash, &info.sender)?;

    Ok(Response::new().add_event(
        Event::new("principal_bind")
            .add_attribute("owner", info.sender)
            .add_attribute("did_hash", did_hash)
            .add_attribute("attested_until", expiry.to_string()),
    ))
}

fn refresh_binding(
    deps: DepsMut,
    env: Env,
    info: MessageInfo,
    expiry: u64,
    attestor_sig: String,
) -> Result<Response, ContractError> {
    let cfg = CONFIG.load(deps.storage)?;
    let mut p = load_principal(deps.as_ref(), &info.sender)?;
    let now = env.block.time.seconds();
    check_attestation_window(&cfg, now, expiry)?;
    let payload = bind_payload(
        &env.block.chain_id,
        env.contract.address.as_str(),
        info.sender.as_str(),
        &p.did_hash,
        expiry,
    );
    verify(deps.api, &payload, &attestor_sig, cfg.attestor_pubkey.as_slice())?;
    p.attested_until = Timestamp::from_seconds(expiry);
    PRINCIPALS.save(deps.storage, &info.sender, &p)?;
    Ok(Response::new().add_event(
        Event::new("principal_refresh")
            .add_attribute("owner", info.sender)
            .add_attribute("did_hash", p.did_hash)
            .add_attribute("attested_until", expiry.to_string()),
    ))
}

fn set_human_cap(
    deps: DepsMut,
    info: MessageInfo,
    daily_cap: Uint128,
) -> Result<Response, ContractError> {
    let mut p = load_principal(deps.as_ref(), &info.sender)?;
    p.human_daily_cap = daily_cap;
    PRINCIPALS.save(deps.storage, &info.sender, &p)?;
    Ok(Response::new().add_event(
        Event::new("human_cap")
            .add_attribute("owner", info.sender)
            .add_attribute("daily_cap", daily_cap),
    ))
}

// ---------------------------------------------------------------------------
// agents
// ---------------------------------------------------------------------------

fn register_agents(
    deps: DepsMut,
    env: Env,
    info: MessageInfo,
    agents: Vec<NewAgent>,
) -> Result<Response, ContractError> {
    if agents.is_empty() || agents.len() > MAX_BATCH {
        return Err(ContractError::BatchTooLarge);
    }
    let cfg = CONFIG.load(deps.storage)?;
    let mut p = load_principal(deps.as_ref(), &info.sender)?;
    let now = env.block.time.seconds();
    if now >= p.attested_until.seconds() {
        return Err(ContractError::NotBound);
    }
    let new_count = p
        .agent_count
        .checked_add(agents.len() as u32)
        .ok_or(ContractError::TooManyAgents)?;
    if new_count > cfg.max_agents_per_principal {
        return Err(ContractError::TooManyAgents);
    }

    let mut resp = Response::new();
    for a in agents {
        let (pk, _) = parse_pubkey_hex(&a.agent_pubkey)?;
        check_label(&a.label)?;
        check_scopes(&a.scopes)?;
        if a.expiry <= now {
            return Err(ContractError::field("expiry"));
        }
        if AGENTS.has(deps.storage, &pk) {
            return Err(ContractError::AgentExists);
        }
        let agent = Agent {
            owner: info.sender.clone(),
            label: a.label,
            scopes: a.scopes,
            daily_spend_cap: a.daily_spend_cap,
            expiry: Timestamp::from_seconds(a.expiry),
            epoch: p.revocation_epoch,
            status: AgentStatus::Active,
            nonce: 0,
            created_at: env.block.time,
        };
        AGENTS.save(deps.storage, &pk, &agent)?;
        OWNER_AGENTS.save(deps.storage, (&info.sender, &pk), &())?;
        resp = resp.add_event(
            Event::new("agent_register")
                .add_attribute("owner", info.sender.as_str())
                .add_attribute("agent", pk)
                .add_attribute("epoch", p.revocation_epoch.to_string())
                .add_attribute("expiry", a.expiry.to_string()),
        );
    }
    p.agent_count = new_count;
    PRINCIPALS.save(deps.storage, &info.sender, &p)?;
    Ok(resp)
}

#[allow(clippy::too_many_arguments)]
fn update_agent(
    deps: DepsMut,
    env: Env,
    info: MessageInfo,
    agent_pubkey: String,
    scopes: Option<Vec<String>>,
    daily_spend_cap: Option<Uint128>,
    expiry: Option<u64>,
    label: Option<String>,
) -> Result<Response, ContractError> {
    let (pk, _) = parse_pubkey_hex(&agent_pubkey)?;
    let mut agent = AGENTS
        .may_load(deps.storage, &pk)?
        .ok_or(ContractError::AgentNotFound)?;
    if agent.owner != info.sender {
        return Err(ContractError::Unauthorized);
    }
    if let Some(scopes) = scopes {
        check_scopes(&scopes)?;
        agent.scopes = scopes;
    }
    if let Some(cap) = daily_spend_cap {
        agent.daily_spend_cap = cap;
    }
    if let Some(expiry) = expiry {
        if expiry <= env.block.time.seconds() {
            return Err(ContractError::field("expiry"));
        }
        agent.expiry = Timestamp::from_seconds(expiry);
    }
    if let Some(label) = label {
        check_label(&label)?;
        agent.label = label;
    }
    AGENTS.save(deps.storage, &pk, &agent)?;
    Ok(Response::new().add_event(
        Event::new("agent_update")
            .add_attribute("owner", info.sender)
            .add_attribute("agent", pk),
    ))
}

fn revoke_agent(
    deps: DepsMut,
    info: MessageInfo,
    agent_pubkey: String,
) -> Result<Response, ContractError> {
    let (pk, _) = parse_pubkey_hex(&agent_pubkey)?;
    let mut agent = AGENTS
        .may_load(deps.storage, &pk)?
        .ok_or(ContractError::AgentNotFound)?;
    if agent.owner != info.sender {
        return Err(ContractError::Unauthorized);
    }
    if agent.status == AgentStatus::Revoked {
        return Err(ContractError::invalid("revoked"));
    }
    let mut p = load_principal(deps.as_ref(), &info.sender)?;
    if agent.epoch == p.revocation_epoch {
        p.agent_count = p.agent_count.saturating_sub(1);
    }
    p.revocations = p.revocations.saturating_add(1);
    agent.status = AgentStatus::Revoked;
    AGENTS.save(deps.storage, &pk, &agent)?;
    PRINCIPALS.save(deps.storage, &info.sender, &p)?;
    Ok(Response::new().add_event(
        Event::new("agent_revoke")
            .add_attribute("owner", info.sender)
            .add_attribute("agent", pk),
    ))
}

fn revoke_all(deps: DepsMut, info: MessageInfo) -> Result<Response, ContractError> {
    let mut p = load_principal(deps.as_ref(), &info.sender)?;
    p.revocation_epoch = p
        .revocation_epoch
        .checked_add(1)
        .ok_or_else(|| StdError::generic_err("epoch overflow"))?;
    p.revocations = p.revocations.saturating_add(1);
    // Every agent registered before this point is now invalid ("epoch"), so the
    // active count starts again from zero and the human can register a fresh set.
    p.agent_count = 0;
    PRINCIPALS.save(deps.storage, &info.sender, &p)?;
    Ok(Response::new().add_event(
        Event::new("revoke_all")
            .add_attribute("owner", info.sender)
            .add_attribute("new_epoch", p.revocation_epoch.to_string()),
    ))
}

// ---------------------------------------------------------------------------
// vault and payments
// ---------------------------------------------------------------------------

fn deposit(deps: DepsMut, info: MessageInfo) -> Result<Response, ContractError> {
    let cfg = CONFIG.load(deps.storage)?;
    load_principal(deps.as_ref(), &info.sender)?;
    let amount = must_pay(&info, &cfg.denom).map_err(|_| ContractError::WrongDenom)?;
    let balance = VAULT
        .may_load(deps.storage, &info.sender)?
        .unwrap_or_default()
        .checked_add(amount)?;
    VAULT.save(deps.storage, &info.sender, &balance)?;
    Ok(Response::new().add_event(
        Event::new("deposit")
            .add_attribute("owner", info.sender)
            .add_attribute("amount", amount)
            .add_attribute("balance", balance),
    ))
}

fn withdraw(deps: DepsMut, info: MessageInfo, amount: Uint128) -> Result<Response, ContractError> {
    let cfg = CONFIG.load(deps.storage)?;
    if amount.is_zero() {
        return Err(ContractError::field("amount"));
    }
    let balance = VAULT.may_load(deps.storage, &info.sender)?.unwrap_or_default();
    if balance < amount {
        return Err(ContractError::InsufficientVault);
    }
    let left = balance.checked_sub(amount)?;
    VAULT.save(deps.storage, &info.sender, &left)?;
    Ok(Response::new()
        .add_message(BankMsg::Send {
            to_address: info.sender.to_string(),
            amount: coins(amount.u128(), cfg.denom),
        })
        .add_event(
            Event::new("withdraw")
                .add_attribute("owner", info.sender)
                .add_attribute("amount", amount)
                .add_attribute("balance", left),
        ))
}

#[allow(clippy::too_many_arguments)]
fn pay_signed(
    deps: DepsMut,
    env: Env,
    agent_pubkey: String,
    to: String,
    amount: Uint128,
    nonce: u64,
    expiry: u64,
    sig: String,
) -> Result<Response, ContractError> {
    let cfg = CONFIG.load(deps.storage)?;
    let now = env.block.time.seconds();
    let (pk, pk_bytes) = parse_pubkey_hex(&agent_pubkey)?;
    no_pipe(&to)?;
    let to_addr = deps.api.addr_validate(&to)?;

    let mut agent = AGENTS
        .may_load(deps.storage, &pk)?
        .ok_or(ContractError::AgentNotFound)?;
    let principal = PRINCIPALS.may_load(deps.storage, &agent.owner)?;
    if let Some(reason) = invalid_reason(&agent, principal.as_ref(), now) {
        return Err(ContractError::invalid(reason));
    }
    let principal = principal.ok_or(ContractError::NotBound)?;
    if !agent.scopes.iter().any(|s| s == PAY_SCOPE) {
        return Err(ContractError::invalid("scope"));
    }
    if now >= expiry {
        return Err(ContractError::IntentExpired);
    }
    let expected = agent
        .nonce
        .checked_add(1)
        .ok_or_else(|| StdError::generic_err("nonce overflow"))?;
    if nonce != expected {
        return Err(ContractError::BadNonce { expected });
    }
    if amount.is_zero() {
        return Err(ContractError::field("amount"));
    }

    let payload = pay_payload(
        &env.block.chain_id,
        env.contract.address.as_str(),
        &pk,
        to_addr.as_str(),
        &amount.to_string(),
        nonce,
        expiry,
    );
    verify(deps.api, &payload, &sig, &pk_bytes)?;

    let day = now / DAY_SECS;
    let owner = agent.owner.clone();

    let agent_spent = AGENT_SPEND
        .may_load(deps.storage, (&pk, day))?
        .unwrap_or_default()
        .checked_add(amount)?;
    if agent_spent > agent.daily_spend_cap {
        return Err(ContractError::AgentCapExceeded);
    }
    let human_spent = HUMAN_SPEND
        .may_load(deps.storage, (&owner, day))?
        .unwrap_or_default()
        .checked_add(amount)?;
    if human_spent > principal.human_daily_cap {
        return Err(ContractError::HumanCapExceeded);
    }
    let vault = VAULT.may_load(deps.storage, &owner)?.unwrap_or_default();
    if vault < amount {
        return Err(ContractError::InsufficientVault);
    }

    agent.nonce = nonce;
    AGENTS.save(deps.storage, &pk, &agent)?;
    AGENT_SPEND.save(deps.storage, (&pk, day), &agent_spent)?;
    HUMAN_SPEND.save(deps.storage, (&owner, day), &human_spent)?;
    VAULT.save(deps.storage, &owner, &vault.checked_sub(amount)?)?;
    // Lazy pruning: drop yesterday's per-agent entry for this agent.
    if day > 0 {
        AGENT_SPEND.remove(deps.storage, (&pk, day - 1));
    }

    Ok(Response::new()
        .add_message(BankMsg::Send {
            to_address: to_addr.to_string(),
            amount: coins(amount.u128(), cfg.denom),
        })
        .add_event(
            Event::new("pay")
                .add_attribute("owner", owner)
                .add_attribute("agent", pk)
                .add_attribute("to", to_addr)
                .add_attribute("amount", amount)
                .add_attribute("nonce", nonce.to_string()),
        ))
}

// ---------------------------------------------------------------------------
// services, receipts, reports
// ---------------------------------------------------------------------------

fn register_service(
    deps: DepsMut,
    info: MessageInfo,
    service_id: String,
    gateway_pubkey: String,
    policy_hash: String,
    url: String,
) -> Result<Response, ContractError> {
    check_service_id(&service_id)?;
    let (gw, _) = parse_pubkey_hex(&gateway_pubkey)?;
    check_hex64(&policy_hash, "policy_hash")?;
    check_url(&url)?;
    if SERVICES.has(deps.storage, &service_id) {
        return Err(ContractError::ServiceExists);
    }
    let service = Service {
        operator: info.sender.clone(),
        gateway_pubkey: gw,
        policy_hash,
        url,
        verified: false,
    };
    SERVICES.save(deps.storage, &service_id, &service)?;
    Ok(Response::new().add_event(
        Event::new("service_register")
            .add_attribute("service_id", service_id)
            .add_attribute("operator", info.sender)
            .add_attribute("policy_hash", service.policy_hash),
    ))
}

fn update_policy(
    deps: DepsMut,
    info: MessageInfo,
    service_id: String,
    policy_hash: String,
    gateway_pubkey: Option<String>,
    url: Option<String>,
) -> Result<Response, ContractError> {
    let mut service = load_service_as_operator(deps.as_ref(), &service_id, &info.sender)?;
    check_hex64(&policy_hash, "policy_hash")?;
    service.policy_hash = policy_hash;
    if let Some(gw) = gateway_pubkey {
        service.gateway_pubkey = parse_pubkey_hex(&gw)?.0;
    }
    if let Some(url) = url {
        check_url(&url)?;
        service.url = url;
    }
    SERVICES.save(deps.storage, &service_id, &service)?;
    Ok(Response::new().add_event(
        Event::new("policy_update")
            .add_attribute("service_id", service_id)
            .add_attribute("policy_hash", service.policy_hash),
    ))
}

#[allow(clippy::too_many_arguments)]
fn submit_receipt(
    deps: DepsMut,
    env: Env,
    info: MessageInfo,
    service_id: String,
    epoch: u64,
    merkle_root: String,
    total_units: u64,
    humans: u32,
) -> Result<Response, ContractError> {
    let cfg = CONFIG.load(deps.storage)?;
    load_service_as_operator(deps.as_ref(), &service_id, &info.sender)?;
    check_hex64(&merkle_root, "merkle_root")?;
    if epoch > env.block.time.seconds() / cfg.epoch_secs {
        return Err(ContractError::FutureEpoch);
    }
    if RECEIPTS.has(deps.storage, (&service_id, epoch)) {
        return Err(ContractError::ReceiptExists);
    }
    RECEIPTS.save(
        deps.storage,
        (&service_id, epoch),
        &Receipt {
            merkle_root: merkle_root.clone(),
            total_units,
            humans,
            posted_at: env.block.time,
        },
    )?;
    Ok(Response::new().add_event(
        Event::new("receipt")
            .add_attribute("service_id", service_id)
            .add_attribute("epoch", epoch.to_string())
            .add_attribute("root", merkle_root)
            .add_attribute("units", total_units.to_string())
            .add_attribute("humans", humans.to_string()),
    ))
}

fn verify_service(
    deps: DepsMut,
    info: MessageInfo,
    service_id: String,
    verified: bool,
) -> Result<Response, ContractError> {
    let cfg = CONFIG.load(deps.storage)?;
    if info.sender != cfg.admin {
        return Err(ContractError::Unauthorized);
    }
    let mut service = SERVICES
        .may_load(deps.storage, &service_id)?
        .ok_or(ContractError::ServiceNotFound)?;
    service.verified = verified;
    SERVICES.save(deps.storage, &service_id, &service)?;
    Ok(Response::new().add_event(
        Event::new("service_verify")
            .add_attribute("service_id", service_id)
            .add_attribute("verified", verified.to_string()),
    ))
}

fn report(
    deps: DepsMut,
    env: Env,
    info: MessageInfo,
    service_id: String,
    agent_pubkey: String,
    evidence_hash: String,
) -> Result<Response, ContractError> {
    let service = load_service_as_operator(deps.as_ref(), &service_id, &info.sender)?;
    let (pk, _) = parse_pubkey_hex(&agent_pubkey)?;
    check_hex64(&evidence_hash, "evidence_hash")?;
    let agent = AGENTS
        .may_load(deps.storage, &pk)?
        .ok_or(ContractError::AgentNotFound)?;

    let id = REPORT_SEQ.load(deps.storage)? + 1;
    REPORT_SEQ.save(deps.storage, &id)?;
    REPORTS.save(
        deps.storage,
        id,
        &Report {
            service_id: service_id.clone(),
            agent: pk.clone(),
            owner: agent.owner.clone(),
            evidence_hash: evidence_hash.clone(),
            at: env.block.time,
        },
    )?;

    // Anti-griefing: a report costs reputation only when the service is
    // verified by the admin, and at most once per (service, owner, UTC day).
    let day = env.block.time.seconds() / DAY_SECS;
    let strike_key = (service_id.as_str(), &agent.owner, day);
    let counted = service.verified && !REPORT_STRIKES.has(deps.storage, strike_key);
    if counted {
        REPORT_STRIKES.save(deps.storage, strike_key, &())?;
        let against = REPORTS_AGAINST
            .may_load(deps.storage, &agent.owner)?
            .unwrap_or_default()
            .saturating_add(1);
        REPORTS_AGAINST.save(deps.storage, &agent.owner, &against)?;
    }

    Ok(Response::new().add_event(
        Event::new("report")
            .add_attribute("service_id", service_id)
            .add_attribute("agent", pk)
            .add_attribute("owner", agent.owner)
            .add_attribute("evidence_hash", evidence_hash)
            .add_attribute("id", id.to_string())
            .add_attribute("counted", counted.to_string()),
    ))
}

// ---------------------------------------------------------------------------
// bonds (stretch; never slashed) and admin
// ---------------------------------------------------------------------------

fn post_bond(deps: DepsMut, info: MessageInfo) -> Result<Response, ContractError> {
    let cfg = CONFIG.load(deps.storage)?;
    let mut p = load_principal(deps.as_ref(), &info.sender)?;
    let amount = must_pay(&info, &cfg.denom).map_err(|_| ContractError::WrongDenom)?;
    p.bond = p.bond.checked_add(amount)?;
    PRINCIPALS.save(deps.storage, &info.sender, &p)?;
    Ok(Response::new().add_event(
        Event::new("bond")
            .add_attribute("owner", info.sender)
            .add_attribute("action", "post")
            .add_attribute("amount", amount)
            .add_attribute("bond", p.bond),
    ))
}

fn withdraw_bond(
    deps: DepsMut,
    info: MessageInfo,
    amount: Uint128,
) -> Result<Response, ContractError> {
    let cfg = CONFIG.load(deps.storage)?;
    let mut p = load_principal(deps.as_ref(), &info.sender)?;
    if amount.is_zero() {
        return Err(ContractError::field("amount"));
    }
    if p.bond < amount {
        return Err(ContractError::InsufficientBond);
    }
    p.bond = p.bond.checked_sub(amount)?;
    PRINCIPALS.save(deps.storage, &info.sender, &p)?;
    Ok(Response::new()
        .add_message(BankMsg::Send {
            to_address: info.sender.to_string(),
            amount: coins(amount.u128(), cfg.denom),
        })
        .add_event(
            Event::new("bond")
                .add_attribute("owner", info.sender)
                .add_attribute("action", "withdraw")
                .add_attribute("amount", amount)
                .add_attribute("bond", p.bond),
        ))
}

fn update_config(
    deps: DepsMut,
    info: MessageInfo,
    attestor_pubkey: Option<Binary>,
    epoch_secs: Option<u64>,
    bind_ttl_max_secs: Option<u64>,
    max_agents_per_principal: Option<u32>,
) -> Result<Response, ContractError> {
    let mut cfg = CONFIG.load(deps.storage)?;
    if info.sender != cfg.admin {
        return Err(ContractError::Unauthorized);
    }
    if let Some(pk) = attestor_pubkey {
        check_pubkey_bytes(pk.as_slice())?;
        cfg.attestor_pubkey = pk;
    }
    if let Some(e) = epoch_secs {
        if e == 0 {
            return Err(ContractError::field("epoch_secs"));
        }
        cfg.epoch_secs = e;
    }
    if let Some(t) = bind_ttl_max_secs {
        if t == 0 {
            return Err(ContractError::field("bind_ttl_max_secs"));
        }
        cfg.bind_ttl_max_secs = t;
    }
    if let Some(m) = max_agents_per_principal {
        cfg.max_agents_per_principal = m;
    }
    CONFIG.save(deps.storage, &cfg)?;
    Ok(Response::new().add_event(Event::new("config").add_attribute("admin", cfg.admin)))
}

// ---------------------------------------------------------------------------
// queries
// ---------------------------------------------------------------------------

#[cfg_attr(not(feature = "library"), entry_point)]
pub fn query(deps: Deps, env: Env, msg: QueryMsg) -> StdResult<Binary> {
    match msg {
        QueryMsg::Config {} => to_json_binary(&CONFIG.load(deps.storage)?),
        QueryMsg::Principal { owner } => {
            let owner = deps.api.addr_validate(&owner)?;
            to_json_binary(&principal_view(deps, &env, &owner)?)
        }
        QueryMsg::PrincipalByDid { did_hash } => {
            let view = match DID_OWNER.may_load(deps.storage, &did_hash)? {
                Some(owner) => principal_view(deps, &env, &owner)?,
                None => None,
            };
            to_json_binary(&view)
        }
        QueryMsg::Agent { agent_pubkey } => {
            let pk = agent_pubkey.to_ascii_lowercase();
            let agent = AGENTS
                .may_load(deps.storage, &pk)?
                .ok_or_else(|| StdError::not_found("agent"))?;
            to_json_binary(&agent_view(deps, &env, pk, agent)?)
        }
        QueryMsg::AgentsOf {
            owner,
            start_after,
            limit,
        } => to_json_binary(&agents_of(deps, &env, owner, start_after, limit)?),
        QueryMsg::Spend { owner, day } => {
            let owner = deps.api.addr_validate(&owner)?;
            let day = day.unwrap_or(env.block.time.seconds() / DAY_SECS);
            let human_spent = HUMAN_SPEND
                .may_load(deps.storage, (&owner, day))?
                .unwrap_or_default();
            let human_cap = PRINCIPALS
                .may_load(deps.storage, &owner)?
                .map(|p| p.human_daily_cap)
                .unwrap_or_default();
            to_json_binary(&SpendResponse {
                human_spent,
                human_cap,
                day,
            })
        }
        QueryMsg::Vault { owner } => {
            let owner = deps.api.addr_validate(&owner)?;
            to_json_binary(&VAULT.may_load(deps.storage, &owner)?.unwrap_or_default())
        }
        QueryMsg::Service { service_id } => {
            to_json_binary(&SERVICES.may_load(deps.storage, &service_id)?)
        }
        QueryMsg::Receipt { service_id, epoch } => {
            to_json_binary(&RECEIPTS.may_load(deps.storage, (&service_id, epoch))?)
        }
        QueryMsg::Reputation { owner } => {
            let owner = deps.api.addr_validate(&owner)?;
            to_json_binary(&reputation_view(deps, &env, &owner)?)
        }
    }
}

fn principal_view(deps: Deps, env: &Env, owner: &Addr) -> StdResult<Option<PrincipalView>> {
    let now = env.block.time.seconds();
    Ok(PRINCIPALS.may_load(deps.storage, owner)?.map(|p| PrincipalView {
        owner: owner.to_string(),
        bound: now < p.attested_until.seconds(),
        did_hash: p.did_hash,
        attested_until: p.attested_until.seconds(),
        revocation_epoch: p.revocation_epoch,
        human_daily_cap: p.human_daily_cap,
        bond: p.bond,
        created_at: p.created_at.seconds(),
        revocations: p.revocations,
        agent_count: p.agent_count,
    }))
}

fn agent_view(deps: Deps, env: &Env, pk: String, agent: Agent) -> StdResult<AgentView> {
    let principal = PRINCIPALS.may_load(deps.storage, &agent.owner)?;
    let reason = invalid_reason(&agent, principal.as_ref(), env.block.time.seconds());
    Ok(AgentView {
        agent_pubkey: pk,
        owner: agent.owner.to_string(),
        did_hash: principal
            .as_ref()
            .map(|p| p.did_hash.clone())
            .unwrap_or_default(),
        label: agent.label,
        scopes: agent.scopes,
        daily_spend_cap: agent.daily_spend_cap,
        expiry: agent.expiry.seconds(),
        epoch: agent.epoch,
        principal_epoch: principal.map(|p| p.revocation_epoch).unwrap_or_default(),
        nonce: agent.nonce,
        valid: reason.is_none(),
        reason: reason.map(str::to_string),
    })
}

fn agents_of(
    deps: Deps,
    env: &Env,
    owner: String,
    start_after: Option<String>,
    limit: Option<u32>,
) -> StdResult<Vec<AgentView>> {
    let owner = deps.api.addr_validate(&owner)?;
    let limit = limit.unwrap_or(DEFAULT_PAGE).min(MAX_PAGE) as usize;
    let start = start_after.map(|s| s.to_ascii_lowercase());
    let min = start.as_deref().map(Bound::exclusive);
    OWNER_AGENTS
        .prefix(&owner)
        .keys(deps.storage, min, None, Order::Ascending)
        .take(limit)
        .map(|k| {
            let pk = k?;
            let agent = AGENTS.load(deps.storage, &pk)?;
            agent_view(deps, env, pk, agent)
        })
        .collect()
}

fn reputation_view(deps: Deps, env: &Env, owner: &Addr) -> StdResult<ReputationView> {
    let now = env.block.time.seconds();
    let reports_against = REPORTS_AGAINST
        .may_load(deps.storage, owner)?
        .unwrap_or_default();
    let view = match PRINCIPALS.may_load(deps.storage, owner)? {
        Some(p) => {
            let tenure_days = now.saturating_sub(p.created_at.seconds()) / DAY_SECS;
            let bound = now < p.attested_until.seconds();
            ReputationView {
                tenure_days,
                reports_against,
                revocations: p.revocations,
                bound,
                score: reputation::score(tenure_days, reports_against, p.revocations, bound),
            }
        }
        None => ReputationView {
            tenure_days: 0,
            reports_against,
            revocations: 0,
            bound: false,
            score: 0,
        },
    };
    Ok(view)
}
