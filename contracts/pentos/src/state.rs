use cosmwasm_schema::cw_serde;
use cosmwasm_std::{Addr, Binary, Timestamp, Uint128};
use cw_storage_plus::{Item, Map};

pub const DAY_SECS: u64 = 86_400;

#[cw_serde]
pub struct Config {
    pub admin: Addr,
    /// 33-byte compressed secp256k1 pubkey of the attestor
    pub attestor_pubkey: Binary,
    pub denom: String,
    pub epoch_secs: u64,
    pub bind_ttl_max_secs: u64,
    pub max_agents_per_principal: u32,
}

#[cw_serde]
pub struct Principal {
    /// sha256("pentos/did/v1|" + did), lowercase hex, 64 chars.
    /// Empty once the principal is detached from its DID (another address
    /// re-bound the DID after this binding lapsed, or the admin used Unbind).
    /// A detached principal keeps its bond record; its vault stays in VAULT.
    pub did_hash: String,
    pub attested_until: Timestamp,
    pub revocation_epoch: u32,
    /// umec per UTC day, shared by all agents of this human
    pub human_daily_cap: Uint128,
    /// stretch; stored but never slashed
    pub bond: Uint128,
    pub created_at: Timestamp,
    /// count of RevokeAgent + RevokeAll calls
    pub revocations: u32,
    /// agents valid at the current revocation epoch (RevokeAll resets it to 0)
    pub agent_count: u32,
}

#[cw_serde]
pub enum AgentStatus {
    Active,
    Revoked,
}

#[cw_serde]
pub struct Agent {
    pub owner: Addr,
    pub label: String,
    pub scopes: Vec<String>,
    /// umec per UTC day for this agent
    pub daily_spend_cap: Uint128,
    pub expiry: Timestamp,
    pub epoch: u32,
    pub status: AgentStatus,
    /// last used payment nonce (next valid nonce is nonce + 1)
    pub nonce: u64,
    pub created_at: Timestamp,
    /// the owner's DID at registration, so reports reach the human even after
    /// the address is detached. Empty for agents stored before 0.3.0.
    #[serde(default)]
    pub did_hash: String,
}

#[cw_serde]
pub struct Service {
    pub operator: Addr,
    /// 33-byte compressed secp256k1 pubkey, lowercase hex (66 chars)
    pub gateway_pubkey: String,
    /// sha256 hex of the RFC 8785 canonical policy JSON
    pub policy_hash: String,
    /// base URL; discovery lives at {url}/.well-known/pentos.json
    pub url: String,
    /// Set by the admin. Only reports from verified services affect reputation,
    /// because RegisterService is permissionless (anti-griefing).
    pub verified: bool,
}

#[cw_serde]
pub struct Receipt {
    pub merkle_root: String,
    pub total_units: u64,
    pub humans: u32,
    pub posted_at: Timestamp,
}

#[cw_serde]
pub struct Report {
    pub service_id: String,
    pub agent: String,
    pub owner: Addr,
    pub evidence_hash: String,
    pub at: Timestamp,
    /// The DID the report was filed against (0.4.0; empty on older reports).
    #[serde(default)]
    pub did_hash: String,
    /// Whether it struck the DID (0.4.0; None on older reports, where VoidReport
    /// works it out from the strike record).
    #[serde(default)]
    pub counted: Option<bool>,
    /// Set by VoidReport (0.4.0).
    #[serde(default)]
    pub voided: bool,
}

pub const CONFIG: Item<Config> = Item::new("cfg");
/// Two-step admin transfer: set by ProposeAdmin, consumed by AcceptAdmin.
pub const PENDING_ADMIN: Item<Addr> = Item::new("pa");
pub const PRINCIPALS: Map<&Addr, Principal> = Map::new("p");
/// did_hash -> owner (one DID, one principal)
pub const DID_OWNER: Map<&str, Addr> = Map::new("d");
/// agent pubkey hex -> Agent
pub const AGENTS: Map<&str, Agent> = Map::new("a");
pub const OWNER_AGENTS: Map<(&Addr, &str), ()> = Map::new("oa");
pub const VAULT: Map<&Addr, Uint128> = Map::new("v");
/// (owner, utc_day) -> spent umec
pub const HUMAN_SPEND: Map<(&Addr, u64), Uint128> = Map::new("hs");
/// (agent pubkey hex, utc_day) -> spent umec
pub const AGENT_SPEND: Map<(&str, u64), Uint128> = Map::new("as");
pub const SERVICES: Map<&str, Service> = Map::new("s");
/// (service_id, epoch) -> Receipt
pub const RECEIPTS: Map<(&str, u64), Receipt> = Map::new("r");
pub const REPORTS: Map<u64, Report> = Map::new("rp");
pub const REPORT_SEQ: Item<u64> = Item::new("rps");
/// Before 0.3.0: report strikes per owner address. Read only by migrate.
pub const REPORTS_AGAINST: Map<&Addr, u32> = Map::new("ra");

/// Reputation facts kept per DID, so they follow the human across addresses
/// (spec 3.2 rule 1): re-binding the DID from another address keeps them.
#[cw_serde]
pub struct DidRecord {
    /// first time any address bound this DID (tenure)
    pub first_bound: Timestamp,
    /// counted revocations (RevokeAgent of a usable agent, RevokeAll)
    pub revocations: u32,
    /// counted reports: at most one per (verified service, DID, UTC day)
    pub reports_against: u32,
}
pub const DID_REP: Map<&str, DidRecord> = Map::new("dr");
/// (service_id, did_hash, utc_day) -> () once a strike was counted.
pub const DID_STRIKES: Map<(&str, &str, u64), ()> = Map::new("ds");
/// (did_hash, address) -> () for addresses the admin unbound from a DID: they
/// cannot bind that DID again, even with an attestation that has not expired.
pub const UNBOUND_FROM: Map<(&str, &Addr), ()> = Map::new("ub");
