#[cfg(not(feature = "library"))]
use cosmwasm_std::entry_point;
use cosmwasm_std::{
    coins, to_json_binary, Addr, BankMsg, Binary, Deps, DepsMut, Env, Event, MessageInfo, Order,
    Response, StdError, StdResult, Storage, Timestamp, Uint128,
};
use cw2::{get_contract_version, set_contract_version};
use cw_storage_plus::Bound;
use cw_utils::{must_pay, nonpayable};

use crate::error::ContractError;
use crate::msg::{
    AgentSpendResponse, AgentView, ExecuteMsg, InstantiateMsg, MigrateMsg, NewAgent,
    PrincipalView, QueryMsg, ReputationView, SpendResponse,
};
use crate::reputation;
use crate::sig::{bind_payload, pay_payload, register_payload, verify};
use crate::state::{
    Agent, AgentStatus, Config, Principal, Receipt, Report, Service, AGENTS, AGENT_SPEND, CONFIG,
    DAY_SECS, DID_OWNER, HUMAN_SPEND, OWNER_AGENTS, PENDING_ADMIN, PRINCIPALS, RECEIPTS, REPORTS,
    REPORTS_AGAINST, REPORT_SEQ, SERVICES, VAULT, DID_REP, DID_STRIKES, UNBOUND_FROM, DidRecord,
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
/// FR-02: attestations live at most 7 days.
pub const MAX_BIND_TTL_SECS: u64 = 7 * DAY_SECS;
/// Upper bound for `max_agents_per_principal`.
pub const MAX_AGENTS_LIMIT: u32 = 1_000;
/// An agent registration (or UpdateAgent expiry) reaches at most a year ahead.
pub const MAX_AGENT_TTL_SECS: u64 = 365 * DAY_SECS;
/// A signed payment intent may expire at most a day ahead.
pub const MAX_INTENT_TTL_SECS: u64 = DAY_SECS;
/// Once a binding has lapsed for this long, another address holding a fresh
/// attestation for the same DID may take it over (lost key, squatted DID).
pub const DID_REBIND_GRACE_SECS: u64 = DAY_SECS;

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
    check_bind_ttl(msg.bind_ttl_max_secs)?;
    check_max_agents(msg.max_agents_per_principal)?;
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
    // Only Deposit and PostBond take funds; anything attached elsewhere would be
    // trapped in the contract, so refuse it.
    if !matches!(msg, ExecuteMsg::Deposit {} | ExecuteMsg::PostBond {}) {
        nonpayable(&info).map_err(|_| ContractError::NonPayable)?;
    }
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
        ExecuteMsg::RevokeAgent { agent_pubkey } => revoke_agent(deps, env, info, agent_pubkey),
        ExecuteMsg::RevokeAll {} => revoke_all(deps, env, info),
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
        ExecuteMsg::VoidReport { id } => void_report(deps, env, info, id),
        ExecuteMsg::AllowRebind { did_hash, addr } => allow_rebind(deps, info, did_hash, addr),
        ExecuteMsg::VerifyService {
            service_id,
            verified,
            expect_gateway_pubkey,
            expect_url,
            expect_policy_hash,
        } => verify_service(
            deps,
            info,
            service_id,
            verified,
            ServicePins {
                gateway_pubkey: expect_gateway_pubkey,
                url: expect_url,
                policy_hash: expect_policy_hash,
            },
        ),
        ExecuteMsg::Report {
            service_id,
            agent_pubkey,
            evidence_hash,
        } => report(deps, env, info, service_id, agent_pubkey, evidence_hash),
        ExecuteMsg::PostBond {} => post_bond(deps, info),
        ExecuteMsg::WithdrawBond { amount } => withdraw_bond(deps, info, amount),
        ExecuteMsg::UpdateConfig {
            attestor_pubkey,
            bind_ttl_max_secs,
            max_agents_per_principal,
        } => update_config(
            deps,
            info,
            attestor_pubkey,
            bind_ttl_max_secs,
            max_agents_per_principal,
        ),
        ExecuteMsg::ProposeAdmin { new_admin } => propose_admin(deps, info, new_admin),
        ExecuteMsg::AcceptAdmin {} => accept_admin(deps, info),
        ExecuteMsg::Unbind { did_hash } => unbind(deps, env, info, did_hash),
    }
}

/// "1.2.3" -> [1, 2, 3]; pre-release / build suffixes are ignored.
fn parse_version(v: &str) -> Option<Vec<u64>> {
    let core = v.split(['-', '+']).next()?;
    core.split('.').map(|p| p.parse::<u64>().ok()).collect()
}

#[cfg_attr(not(feature = "library"), entry_point)]
pub fn migrate(deps: DepsMut, _env: Env, _msg: MigrateMsg) -> Result<Response, ContractError> {
    let stored = get_contract_version(deps.storage)?;
    if stored.contract != CONTRACT_NAME {
        return Err(ContractError::InvalidMigration {
            reason: format!("cannot migrate from {}", stored.contract),
        });
    }
    let (from, to) = match (parse_version(&stored.version), parse_version(CONTRACT_VERSION)) {
        (Some(f), Some(t)) => (f, t),
        _ => {
            return Err(ContractError::InvalidMigration {
                reason: format!("unparseable version {}", stored.version),
            })
        }
    };
    if from > to {
        return Err(ContractError::InvalidMigration {
            reason: format!("downgrade from {} to {CONTRACT_VERSION}", stored.version),
        });
    }
    // 0.3.0 keeps reputation per DID. Records are not rebuilt here (one pass over
    // every principal would not fit in a block on a large chain): did_record()
    // builds a missing one from the bound address's facts the first time it is needed.
    set_contract_version(deps.storage, CONTRACT_NAME, CONTRACT_VERSION)?;
    Ok(Response::new()
        .add_attribute("action", "migrate")
        .add_attribute("from_version", stored.version)
        .add_attribute("to_version", CONTRACT_VERSION))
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

/// `https://host...`, or `http://` for a loopback host only (local devnets).
fn check_url(url: &str) -> Result<(), ContractError> {
    no_pipe(url)?;
    let bad = || ContractError::field("url");
    if url.len() > MAX_URL_LEN || url.chars().any(|c| c.is_whitespace() || c.is_control()) {
        return Err(bad());
    }
    let (rest, plain_http) = if let Some(r) = url.strip_prefix("https://") {
        (r, false)
    } else if let Some(r) = url.strip_prefix("http://") {
        (r, true)
    } else {
        return Err(bad());
    };
    let authority = rest.split(['/', '?', '#']).next().unwrap_or_default();
    if authority.is_empty() {
        return Err(bad());
    }
    if plain_http {
        let host = match authority.split_once(':') {
            Some((h, port)) => {
                if port.is_empty() || !port.bytes().all(|b| b.is_ascii_digit()) {
                    return Err(bad());
                }
                h
            }
            None => authority,
        };
        if host != "localhost" && host != "127.0.0.1" {
            return Err(bad());
        }
    }
    Ok(())
}

fn check_bind_ttl(ttl: u64) -> Result<(), ContractError> {
    if ttl == 0 || ttl > MAX_BIND_TTL_SECS {
        return Err(ContractError::field("bind_ttl_max_secs"));
    }
    Ok(())
}

fn check_max_agents(max: u32) -> Result<(), ContractError> {
    if max == 0 || max > MAX_AGENTS_LIMIT {
        return Err(ContractError::field("max_agents_per_principal"));
    }
    Ok(())
}

/// Seconds to Timestamp without the overflow panic of `Timestamp::from_seconds`.
fn timestamp(secs: u64, field: &str) -> Result<Timestamp, ContractError> {
    secs.checked_mul(1_000_000_000)
        .map(Timestamp::from_nanos)
        .ok_or_else(|| ContractError::field(field))
}

/// Agent expiry must be in the future and at most MAX_AGENT_TTL_SECS ahead.
fn agent_expiry(now: u64, expiry: u64) -> Result<Timestamp, ContractError> {
    let max = now
        .checked_add(MAX_AGENT_TTL_SECS)
        .ok_or_else(|| ContractError::field("expiry"))?;
    if expiry <= now || expiry > max {
        return Err(ContractError::field("expiry"));
    }
    timestamp(expiry, "expiry")
}

fn load_principal(deps: Deps, owner: &Addr) -> Result<Principal, ContractError> {
    PRINCIPALS
        .may_load(deps.storage, owner)?
        .ok_or(ContractError::NotBound)
}

/// Like load_principal, but a principal detached from its DID counts as unbound.
fn load_attached_principal(deps: Deps, owner: &Addr) -> Result<Principal, ContractError> {
    let p = load_principal(deps, owner)?;
    if p.did_hash.is_empty() {
        return Err(ContractError::NotBound);
    }
    Ok(p)
}

fn only_admin(deps: Deps, sender: &Addr) -> Result<Config, ContractError> {
    let cfg = CONFIG.load(deps.storage)?;
    if cfg.admin != *sender {
        return Err(ContractError::Unauthorized);
    }
    Ok(cfg)
}

fn load_service_as_operator(
    deps: Deps,
    service_id: &str,
    sender: &Addr,
) -> Result<Service, ContractError> {
    let service = SERVICES
        .may_load(deps.storage, service_id)?
        .ok_or(ContractError::ServiceNotFound)?;
    if service.operator != *sender {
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
    // Hard reasons first, so gateways that accept lapsed bindings (require_bound
    // false) still refuse these. Detaching bumps the epoch, so every agent of a
    // detached principal reports "epoch".
    if agent.epoch != p.revocation_epoch {
        return Some("epoch");
    }
    if now >= agent.expiry.seconds() {
        return Some("expired");
    }
    if p.did_hash.is_empty() {
        // detached from its DID (defensive: detaching already moved the epoch)
        return Some("epoch");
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
    if UNBOUND_FROM.has(deps.storage, (did_hash.as_str(), &info.sender)) {
        return Err(ContractError::DidUnbound);
    }

    let mut resp = Response::new();
    // Make the DID's record permanent before anything below can detach its
    // current owner (a missing record is built from that owner's facts).
    if !DID_REP.has(deps.storage, &did_hash) {
        let rec = did_record(deps.storage, &did_hash, env.block.time)?;
        DID_REP.save(deps.storage, &did_hash, &rec)?;
    }
    if let Some(owner) = DID_OWNER.may_load(deps.storage, &did_hash)? {
        if owner != info.sender {
            // Another address holds this DID. It may be taken over only once that
            // binding has lapsed for longer than the grace period (lost key, or a
            // DID squatted with a leaked attestor key).
            if let Some(old) = PRINCIPALS.may_load(deps.storage, &owner)? {
                if old.did_hash == did_hash {
                    let free_at = old
                        .attested_until
                        .seconds()
                        .saturating_add(DID_REBIND_GRACE_SECS);
                    if now < free_at {
                        return Err(ContractError::DidAlreadyBound);
                    }
                    resp = resp.add_event(detach_principal(
                        deps.storage,
                        &owner,
                        old,
                        &env,
                        "rebind",
                    )?);
                }
            }
        }
    }

    let attested_until = timestamp(expiry, "expiry")?;
    let principal = match PRINCIPALS.may_load(deps.storage, &info.sender)? {
        // Detached earlier: re-attach to the new DID. The revocation epoch was
        // bumped at detach, so agents from the old binding stay invalid.
        Some(mut p) if p.did_hash.is_empty() => {
            p.did_hash.clone_from(&did_hash);
            p.attested_until = attested_until;
            p.created_at = env.block.time;
            p
        }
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

    Ok(resp.add_event(
        Event::new("principal_bind")
            .add_attribute("owner", info.sender)
            .add_attribute("did_hash", did_hash)
            .add_attribute("attested_until", expiry.to_string()),
    ))
}

/// Detaches `owner` from its DID: the principal no longer maps to the DID,
/// its revocation epoch is bumped (every agent becomes invalid) and its binding
/// ends now. Vault (VAULT) and bond (kept on the record) stay withdrawable by
/// `owner`; nothing is moved. The caller re-points or removes DID_OWNER.
fn detach_principal(
    storage: &mut dyn Storage,
    owner: &Addr,
    mut p: Principal,
    env: &Env,
    reason: &str,
) -> Result<Event, ContractError> {
    // keep the DID's history before the address stops pointing at it
    if !p.did_hash.is_empty() {
        let rec = did_record(storage, &p.did_hash, env.block.time)?;
        DID_REP.save(storage, &p.did_hash, &rec)?;
    }
    let did_hash = std::mem::take(&mut p.did_hash);
    p.revocation_epoch = p
        .revocation_epoch
        .checked_add(1)
        .ok_or_else(|| StdError::generic_err("epoch overflow"))?;
    p.agent_count = 0;
    if p.attested_until > env.block.time {
        p.attested_until = env.block.time;
    }
    PRINCIPALS.save(storage, owner, &p)?;
    Ok(Event::new("principal_detach")
        .add_attribute("owner", owner.as_str())
        .add_attribute("did_hash", did_hash)
        .add_attribute("reason", reason)
        .add_attribute("new_epoch", p.revocation_epoch.to_string()))
}

/// Admin recovery after an attestor-key compromise: frees a DID.
fn unbind(
    deps: DepsMut,
    env: Env,
    info: MessageInfo,
    did_hash: String,
) -> Result<Response, ContractError> {
    only_admin(deps.as_ref(), &info.sender)?;
    let did_hash = did_hash.to_ascii_lowercase();
    check_hex64(&did_hash, "did_hash")?;
    let owner = DID_OWNER
        .may_load(deps.storage, &did_hash)?
        .ok_or(ContractError::NotBound)?;
    let mut resp = Response::new();
    if let Some(p) = PRINCIPALS.may_load(deps.storage, &owner)? {
        if p.did_hash == did_hash {
            resp = resp.add_event(detach_principal(deps.storage, &owner, p, &env, "admin_unbind")?);
        }
    }
    DID_OWNER.remove(deps.storage, &did_hash);
    // the unbound address must not get the DID back by replaying its attestation
    UNBOUND_FROM.save(deps.storage, (did_hash.as_str(), &owner), &())?;
    Ok(resp.add_event(
        Event::new("principal_unbind")
            .add_attribute("did_hash", did_hash)
            .add_attribute("owner", owner)
            .add_attribute("admin", info.sender),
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
    let mut p = load_attached_principal(deps.as_ref(), &info.sender)?;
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
    p.attested_until = timestamp(expiry, "expiry")?;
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
    let mut p = load_attached_principal(deps.as_ref(), &info.sender)?;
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
    if agents.is_empty() {
        return Err(ContractError::EmptyBatch);
    }
    if agents.len() > MAX_BATCH {
        return Err(ContractError::BatchTooLarge);
    }
    let cfg = CONFIG.load(deps.storage)?;
    let mut p = load_attached_principal(deps.as_ref(), &info.sender)?;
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
        let (pk, pk_bytes) = parse_pubkey_hex(&a.agent_pubkey)?;
        check_label(&a.label)?;
        check_scopes(&a.scopes)?;
        let expiry = agent_expiry(now, a.expiry)?;
        if AGENTS.has(deps.storage, &pk) {
            return Err(ContractError::AgentExists);
        }
        // Proof of possession: the agent key signs (chain, contract, owner, pubkey),
        // so a pubkey seen in the mempool cannot be front-run and squatted.
        let payload = register_payload(
            &env.block.chain_id,
            env.contract.address.as_str(),
            info.sender.as_str(),
            &pk,
        );
        verify(deps.api, &payload, &a.sig, &pk_bytes)?;
        let agent = Agent {
            owner: info.sender.clone(),
            label: a.label,
            scopes: a.scopes,
            daily_spend_cap: a.daily_spend_cap,
            expiry,
            epoch: p.revocation_epoch,
            status: AgentStatus::Active,
            nonce: 0,
            created_at: env.block.time,
            did_hash: p.did_hash.clone(),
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
        agent.expiry = agent_expiry(env.block.time.seconds(), expiry)?;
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
    env: Env,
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
    // Revoking an agent that could still act costs reputation; revoking an
    // expired or epoch-killed one is just cleanup. A lapsed attestation still
    // counts: gateways with require_bound false serve such agents, and letting
    // the binding lapse must not make revocations free.
    let counted = matches!(invalid_reason(&agent, Some(&p), env.block.time.seconds()), None | Some("unbound"));
    if agent.epoch == p.revocation_epoch {
        p.agent_count = p.agent_count.saturating_sub(1);
    }
    if counted {
        p.revocations = p.revocations.saturating_add(1);
        bump_did(deps.storage, &p.did_hash, env.block.time, |r| r.revocations = r.revocations.saturating_add(1))?;
    }
    agent.status = AgentStatus::Revoked;
    AGENTS.save(deps.storage, &pk, &agent)?;
    PRINCIPALS.save(deps.storage, &info.sender, &p)?;
    Ok(Response::new().add_event(
        Event::new("agent_revoke")
            .add_attribute("owner", info.sender)
            .add_attribute("agent", pk)
            .add_attribute("counted", counted.to_string()),
    ))
}

fn revoke_all(deps: DepsMut, env: Env, info: MessageInfo) -> Result<Response, ContractError> {
    let mut p = load_principal(deps.as_ref(), &info.sender)?;
    p.revocation_epoch = p
        .revocation_epoch
        .checked_add(1)
        .ok_or_else(|| StdError::generic_err("epoch overflow"))?;
    p.revocations = p.revocations.saturating_add(1);
    bump_did(deps.storage, &p.did_hash, env.block.time, |r| r.revocations = r.revocations.saturating_add(1))?;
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
    load_attached_principal(deps.as_ref(), &info.sender)?;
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
    if to_addr == env.contract.address {
        // coins sent to the contract itself belong to no vault and could never leave
        return Err(ContractError::InvalidField { field: "to".into() });
    }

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
    match now.checked_add(MAX_INTENT_TTL_SECS) {
        Some(max) if expiry <= max => {}
        _ => return Err(ContractError::field("expiry")),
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
    // Lazy pruning: drop yesterday's entries for this agent and this human.
    if day > 0 {
        AGENT_SPEND.remove(deps.storage, (&pk, day - 1));
        HUMAN_SPEND.remove(deps.storage, (&owner, day - 1));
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
    // The admin verified a gateway key and URL; a new key or URL needs a new
    // verification before its reports count against anyone's reputation.
    let mut reverify = false;
    if let Some(gw) = gateway_pubkey {
        let gw = parse_pubkey_hex(&gw)?.0;
        reverify |= gw != service.gateway_pubkey;
        service.gateway_pubkey = gw;
    }
    if let Some(url) = url {
        check_url(&url)?;
        reverify |= url != service.url;
        service.url = url;
    }
    if reverify {
        service.verified = false;
    }
    SERVICES.save(deps.storage, &service_id, &service)?;
    Ok(Response::new().add_event(
        Event::new("policy_update")
            .add_attribute("service_id", service_id)
            .add_attribute("policy_hash", service.policy_hash)
            .add_attribute("verified", service.verified.to_string()),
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
    // Closed epochs only: the epoch still in progress can gain more usage.
    if epoch >= env.block.time.seconds() / cfg.epoch_secs {
        return Err(ContractError::FutureEpoch);
    }
    // Every human in the tree has at least one unit.
    if humans == 0 || u64::from(humans) > total_units {
        return Err(ContractError::field("humans"));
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

/// What the admin saw when checking a service (VerifyService `expect_*`).
struct ServicePins {
    gateway_pubkey: Option<String>,
    url: Option<String>,
    policy_hash: Option<String>,
}

fn verify_service(
    deps: DepsMut,
    info: MessageInfo,
    service_id: String,
    verified: bool,
    pins: ServicePins,
) -> Result<Response, ContractError> {
    only_admin(deps.as_ref(), &info.sender)?;
    let mut service = SERVICES
        .may_load(deps.storage, &service_id)?
        .ok_or(ContractError::ServiceNotFound)?;
    // stored hex is lowercase; compare pins case-insensitively
    let changed = |field: &str| ContractError::ServiceChanged {
        field: field.to_string(),
    };
    if let Some(pk) = &pins.gateway_pubkey {
        if !pk.eq_ignore_ascii_case(&service.gateway_pubkey) {
            return Err(changed("gateway_pubkey"));
        }
    }
    if let Some(url) = &pins.url {
        if *url != service.url {
            return Err(changed("url"));
        }
    }
    if let Some(h) = &pins.policy_hash {
        if !h.eq_ignore_ascii_case(&service.policy_hash) {
            return Err(changed("policy_hash"));
        }
    }
    service.verified = verified;
    SERVICES.save(deps.storage, &service_id, &service)?;
    Ok(Response::new().add_event(
        Event::new("service_verify")
            .add_attribute("service_id", service_id)
            .add_attribute("verified", verified.to_string())
            .add_attribute(
                "pinned",
                (pins.gateway_pubkey.is_some() || pins.url.is_some() || pins.policy_hash.is_some()).to_string(),
            ),
    ))
}

/// The DID an agent's reports charge: the one stored on the agent, or, for
/// agents stored before 0.3.0, the owner's current DID.
fn agent_did(storage: &dyn Storage, agent: &Agent) -> StdResult<String> {
    if !agent.did_hash.is_empty() {
        return Ok(agent.did_hash.clone());
    }
    Ok(PRINCIPALS
        .may_load(storage, &agent.owner)?
        .map(|p| p.did_hash)
        .unwrap_or_default())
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

    // Anti-griefing: a report costs reputation only when the service is
    // verified by the admin, and at most once per (service, DID, UTC day).
    // The strike lands on the human's DID, wherever the DID is bound now.
    let did_hash = agent_did(deps.storage, &agent)?;
    let day = env.block.time.seconds() / DAY_SECS;
    let strike_key = (service_id.as_str(), did_hash.as_str(), day);
    // An agent of an address the admin unbound from this DID (a squatter) never
    // strikes the DID's real owner.
    let counted = service.verified
        && !did_hash.is_empty()
        && !UNBOUND_FROM.has(deps.storage, (did_hash.as_str(), &agent.owner))
        && !DID_STRIKES.has(deps.storage, strike_key);
    if counted {
        DID_STRIKES.save(deps.storage, strike_key, &())?;
        bump_did(deps.storage, &did_hash, env.block.time, |r| {
            r.reports_against = r.reports_against.saturating_add(1)
        })?;
    }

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
            did_hash: did_hash.clone(),
            counted: Some(counted),
            voided: false,
        },
    )?;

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

fn void_report(deps: DepsMut, env: Env, info: MessageInfo, id: u64) -> Result<Response, ContractError> {
    only_admin(deps.as_ref(), &info.sender)?;
    let mut rep = REPORTS
        .may_load(deps.storage, id)?
        .ok_or(ContractError::ReportNotFound)?;
    if rep.voided {
        return Err(ContractError::ReportVoided);
    }
    let did_hash = if !rep.did_hash.is_empty() {
        rep.did_hash.clone()
    } else {
        // reports filed before 0.4.0 did not store the DID
        match AGENTS.may_load(deps.storage, &rep.agent)? {
            Some(agent) => agent_did(deps.storage, &agent)?,
            None => String::new(),
        }
    };
    let day = rep.at.seconds() / DAY_SECS;
    let strike_key = (rep.service_id.as_str(), did_hash.as_str(), day);
    // before 0.4.0 a report did not record whether it counted: it did if the
    // (service, DID, day) strike is still there (one strike per key, so voiding
    // a second report of that key finds none and gives nothing back twice)
    let counted = !did_hash.is_empty()
        && match rep.counted {
            Some(c) => c && DID_STRIKES.has(deps.storage, strike_key),
            None => DID_STRIKES.has(deps.storage, strike_key),
        };
    if counted {
        // a later report against the same DID that day may count again
        DID_STRIKES.remove(deps.storage, strike_key);
        bump_did(deps.storage, &did_hash, env.block.time, |r| {
            r.reports_against = r.reports_against.saturating_sub(1)
        })?;
    }
    rep.voided = true;
    if rep.did_hash.is_empty() {
        rep.did_hash.clone_from(&did_hash);
    }
    REPORTS.save(deps.storage, id, &rep)?;
    Ok(Response::new().add_event(
        Event::new("report_void")
            .add_attribute("id", id.to_string())
            .add_attribute("service_id", rep.service_id)
            .add_attribute("did_hash", did_hash)
            .add_attribute("uncounted", counted.to_string())
            .add_attribute("admin", info.sender),
    ))
}

fn allow_rebind(
    deps: DepsMut,
    info: MessageInfo,
    did_hash: String,
    addr: String,
) -> Result<Response, ContractError> {
    only_admin(deps.as_ref(), &info.sender)?;
    let did_hash = did_hash.to_ascii_lowercase();
    check_hex64(&did_hash, "did_hash")?;
    let addr = deps.api.addr_validate(&addr)?;
    let key = (did_hash.as_str(), &addr);
    if !UNBOUND_FROM.has(deps.storage, key) {
        return Err(ContractError::NotUnbound);
    }
    UNBOUND_FROM.remove(deps.storage, key);
    Ok(Response::new().add_event(
        Event::new("rebind_allowed")
            .add_attribute("did_hash", did_hash)
            .add_attribute("addr", addr)
            .add_attribute("admin", info.sender),
    ))
}

// ---------------------------------------------------------------------------
// bonds (stretch; never slashed) and admin
// ---------------------------------------------------------------------------

fn post_bond(deps: DepsMut, info: MessageInfo) -> Result<Response, ContractError> {
    let cfg = CONFIG.load(deps.storage)?;
    let mut p = load_attached_principal(deps.as_ref(), &info.sender)?;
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
    bind_ttl_max_secs: Option<u64>,
    max_agents_per_principal: Option<u32>,
) -> Result<Response, ContractError> {
    let mut cfg = only_admin(deps.as_ref(), &info.sender)?;
    if let Some(pk) = attestor_pubkey {
        check_pubkey_bytes(pk.as_slice())?;
        cfg.attestor_pubkey = pk;
    }
    if let Some(t) = bind_ttl_max_secs {
        check_bind_ttl(t)?;
        cfg.bind_ttl_max_secs = t;
    }
    if let Some(m) = max_agents_per_principal {
        check_max_agents(m)?;
        cfg.max_agents_per_principal = m;
    }
    CONFIG.save(deps.storage, &cfg)?;
    Ok(Response::new().add_event(
        Event::new("config")
            .add_attribute("admin", cfg.admin)
            .add_attribute("bind_ttl_max_secs", cfg.bind_ttl_max_secs.to_string())
            .add_attribute(
                "max_agents_per_principal",
                cfg.max_agents_per_principal.to_string(),
            ),
    ))
}

fn propose_admin(
    deps: DepsMut,
    info: MessageInfo,
    new_admin: String,
) -> Result<Response, ContractError> {
    let cfg = only_admin(deps.as_ref(), &info.sender)?;
    let new_admin = deps.api.addr_validate(&new_admin)?;
    PENDING_ADMIN.save(deps.storage, &new_admin)?;
    Ok(Response::new().add_event(
        Event::new("admin_propose")
            .add_attribute("admin", cfg.admin)
            .add_attribute("pending_admin", new_admin),
    ))
}

fn accept_admin(deps: DepsMut, info: MessageInfo) -> Result<Response, ContractError> {
    let pending = PENDING_ADMIN
        .may_load(deps.storage)?
        .ok_or(ContractError::Unauthorized)?;
    if pending != info.sender {
        return Err(ContractError::Unauthorized);
    }
    let mut cfg = CONFIG.load(deps.storage)?;
    let previous = std::mem::replace(&mut cfg.admin, pending);
    CONFIG.save(deps.storage, &cfg)?;
    PENDING_ADMIN.remove(deps.storage);
    Ok(Response::new().add_event(
        Event::new("admin_accept")
            .add_attribute("previous_admin", previous)
            .add_attribute("admin", cfg.admin),
    ))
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
            let did_hash = did_hash.to_ascii_lowercase();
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
        QueryMsg::AgentSpend { agent_pubkey, day } => {
            let pk = agent_pubkey.to_ascii_lowercase();
            let agent = AGENTS
                .may_load(deps.storage, &pk)?
                .ok_or_else(|| StdError::not_found("agent"))?;
            let day = day.unwrap_or(env.block.time.seconds() / DAY_SECS);
            let spent = AGENT_SPEND
                .may_load(deps.storage, (&pk, day))?
                .unwrap_or_default();
            to_json_binary(&AgentSpendResponse {
                agent_pubkey: pk,
                owner: agent.owner.to_string(),
                spent,
                cap: agent.daily_spend_cap,
                day,
            })
        }
        QueryMsg::PendingAdmin {} => {
            to_json_binary(&PENDING_ADMIN.may_load(deps.storage)?.map(|a| a.to_string()))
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
        QueryMsg::Report { id } => to_json_binary(&REPORTS.may_load(deps.storage, id)?),
    }
}

fn principal_view(deps: Deps, env: &Env, owner: &Addr) -> StdResult<Option<PrincipalView>> {
    let now = env.block.time.seconds();
    let Some(p) = PRINCIPALS.may_load(deps.storage, owner)? else {
        return Ok(None);
    };
    // revocations follow the DID; a detached address shows its own history
    let revocations = if p.did_hash.is_empty() {
        p.revocations
    } else {
        did_record(deps.storage, &p.did_hash, env.block.time)?.revocations
    };
    Ok(Some(PrincipalView {
        owner: owner.to_string(),
        bound: now < p.attested_until.seconds(),
        did_hash: p.did_hash,
        attested_until: p.attested_until.seconds(),
        revocation_epoch: p.revocation_epoch,
        human_daily_cap: p.human_daily_cap,
        bond: p.bond,
        created_at: p.created_at.seconds(),
        revocations,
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

/// Reputation of the human behind `owner`: the facts are kept per DID, so a
/// new address bound to the same DID inherits them. An address with no DID
/// (never bound, or detached) has no reputation.
fn reputation_view(deps: Deps, env: &Env, owner: &Addr) -> StdResult<ReputationView> {
    let now = env.block.time.seconds();
    let none = ReputationView {
        tenure_days: 0,
        reports_against: 0,
        revocations: 0,
        bound: false,
        score: 0,
    };
    let Some(p) = PRINCIPALS.may_load(deps.storage, owner)? else {
        return Ok(none);
    };
    if p.did_hash.is_empty() {
        return Ok(none);
    }
    let rec = did_record(deps.storage, &p.did_hash, env.block.time)?;
    let tenure_days = now.saturating_sub(rec.first_bound.seconds()) / DAY_SECS;
    let bound = now < p.attested_until.seconds();
    Ok(ReputationView {
        tenure_days,
        reports_against: rec.reports_against,
        revocations: rec.revocations,
        bound,
        score: reputation::score(tenure_days, rec.reports_against, rec.revocations, bound),
    })
}

/// The DID's reputation record. One that is missing (state from before 0.3.0,
/// which migrate does not rebuild) is built from the facts of the address the
/// DID is bound to, so reputation bookkeeping can never block RevokeAll.
fn did_record(storage: &dyn Storage, did_hash: &str, now: Timestamp) -> StdResult<DidRecord> {
    if let Some(rec) = DID_REP.may_load(storage, did_hash)? {
        return Ok(rec);
    }
    let owner = DID_OWNER.may_load(storage, did_hash)?;
    let principal = match &owner {
        Some(a) => PRINCIPALS.may_load(storage, a)?,
        None => None,
    };
    Ok(match (owner, principal) {
        (Some(a), Some(p)) if p.did_hash == did_hash => DidRecord {
            first_bound: p.created_at,
            revocations: p.revocations,
            reports_against: REPORTS_AGAINST.may_load(storage, &a)?.unwrap_or_default(),
        },
        _ => DidRecord {
            first_bound: now,
            revocations: 0,
            reports_against: 0,
        },
    })
}

/// Applies `f` to the DID's reputation record. No-op for an empty DID (a
/// detached principal has no DID to charge).
fn bump_did(
    storage: &mut dyn Storage,
    did_hash: &str,
    now: Timestamp,
    f: impl FnOnce(&mut DidRecord),
) -> StdResult<()> {
    if did_hash.is_empty() {
        return Ok(());
    }
    let mut rec = did_record(storage, did_hash, now)?;
    f(&mut rec);
    DID_REP.save(storage, did_hash, &rec)
}
