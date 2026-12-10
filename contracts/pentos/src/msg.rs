use cosmwasm_schema::{cw_serde, QueryResponses};
use cosmwasm_std::{Binary, Uint128};

#[allow(unused_imports)]
use crate::state::{Config, Receipt, Service};

#[cw_serde]
pub struct InstantiateMsg {
    /// me1... (use a separate admin key; multisig after the hackathon)
    pub admin: String,
    /// 33-byte compressed secp256k1 pubkey (base64 in JSON)
    pub attestor_pubkey: Binary,
    /// "umec"
    pub denom: String,
    /// 600
    pub epoch_secs: u64,
    /// 604800 (7 days)
    pub bind_ttl_max_secs: u64,
    /// 100
    pub max_agents_per_principal: u32,
}

#[cw_serde]
pub struct NewAgent {
    /// hex, 33-byte compressed secp256k1 pubkey (66 hex chars)
    pub agent_pubkey: String,
    /// <= 32 chars
    pub label: String,
    /// e.g. ["tickets:buy","api:read","pay"]; <= 16 scopes, each <= 32 chars of [a-z0-9:_-]
    pub scopes: Vec<String>,
    pub daily_spend_cap: Uint128,
    /// unix seconds, at most 365 days ahead
    pub expiry: u64,
    /// Proof of key possession: the agent key's 64-byte compact low-S signature
    /// (hex, 128 chars) over
    /// `pentos/reg/v1|chain_id|contract|owner|agent_pubkey_hex`.
    pub sig: String,
}

#[cw_serde]
pub enum ExecuteMsg {
    /// Bind the sender to an ME ID, using an attestor signature over
    /// `pentos/bind/v1|chain_id|contract|sender|did_hash|expiry`.
    BindPrincipal {
        did_hash: String,
        expiry: u64,
        /// 64-byte compact signature, hex (128 chars)
        attestor_sig: String,
    },
    /// Extend `attested_until` for the stored did_hash without touching agents.
    RefreshBinding { expiry: u64, attestor_sig: String },
    /// Shared daily spend cap (umec) across all of the sender's agents.
    SetHumanCap { daily_cap: Uint128 },
    /// 1..=50 agents per call.
    RegisterAgents { agents: Vec<NewAgent> },
    UpdateAgent {
        agent_pubkey: String,
        scopes: Option<Vec<String>>,
        daily_spend_cap: Option<Uint128>,
        expiry: Option<u64>,
        label: Option<String>,
    },
    RevokeAgent { agent_pubkey: String },
    /// Kill switch: bumps the principal's revocation epoch, invalidating every agent.
    RevokeAll {},
    Deposit {},
    Withdraw { amount: Uint128 },
    /// Submitted by anyone (normally the relayer). The agent's signature covers
    /// `pentos/pay/v1|chain_id|contract|agent_pubkey|to|amount|nonce|expiry`.
    PaySigned {
        agent_pubkey: String,
        to: String,
        amount: Uint128,
        nonce: u64,
        expiry: u64,
        sig: String,
    },
    RegisterService {
        service_id: String,
        /// hex, 33-byte compressed secp256k1 pubkey
        gateway_pubkey: String,
        policy_hash: String,
        url: String,
    },
    UpdatePolicy {
        service_id: String,
        policy_hash: String,
        gateway_pubkey: Option<String>,
        url: Option<String>,
    },
    SubmitReceipt {
        service_id: String,
        epoch: u64,
        merkle_root: String,
        total_units: u64,
        humans: u32,
    },
    /// Admin only: mark a service as verified. Only verified services' reports
    /// count toward reputation.
    ///
    /// The optional `expect_*` pins (0.4.0) make the call fail with
    /// `ServiceChanged` if the operator changed the service after the admin
    /// checked it, so verification cannot be front-run with `UpdatePolicy`.
    VerifyService {
        service_id: String,
        verified: bool,
        #[serde(default)]
        expect_gateway_pubkey: Option<String>,
        #[serde(default)]
        expect_url: Option<String>,
        #[serde(default)]
        expect_policy_hash: Option<String>,
    },
    /// Admin only (0.4.0): undo a report. A counted report gives back the
    /// strike on the DID it charged. Every report can be voided once.
    VoidReport { id: u64 },
    /// Admin only (0.4.0): undo the rebind ban `Unbind` put on an address, so
    /// it can bind that DID again (with a fresh attestation).
    AllowRebind { did_hash: String, addr: String },
    /// Files an abuse report against the agent's owner. Never moves funds.
    /// Every report is stored; it costs reputation only if the service is
    /// verified, and at most once per (service, owner, UTC day).
    Report {
        service_id: String,
        agent_pubkey: String,
        evidence_hash: String,
    },
    /// Stretch: bonds are stored and returned, never slashed.
    PostBond {},
    WithdrawBond { amount: Uint128 },
    /// Admin only. `epoch_secs` is fixed at instantiate (receipts are indexed by it).
    UpdateConfig {
        attestor_pubkey: Option<Binary>,
        /// 1..=604800
        bind_ttl_max_secs: Option<u64>,
        /// 1..=1000
        max_agents_per_principal: Option<u32>,
    },
    /// Admin only: step 1 of an admin transfer. Replaces any pending proposal.
    ProposeAdmin { new_admin: String },
    /// Step 2: the proposed address accepts and becomes admin.
    AcceptAdmin {},
    /// Admin only, for recovery after an attestor-key compromise: frees the DID
    /// and detaches its current principal (agents invalid, vault and bond stay
    /// withdrawable by that address).
    Unbind { did_hash: String },
}

#[cw_serde]
pub struct MigrateMsg {}

#[cw_serde]
#[derive(QueryResponses)]
pub enum QueryMsg {
    #[returns(Config)]
    Config {},
    #[returns(Option<PrincipalView>)]
    Principal { owner: String },
    #[returns(Option<PrincipalView>)]
    PrincipalByDid { did_hash: String },
    #[returns(AgentView)]
    Agent { agent_pubkey: String },
    /// Paginated, max 30 per page.
    #[returns(Vec<AgentView>)]
    AgentsOf {
        owner: String,
        start_after: Option<String>,
        limit: Option<u32>,
    },
    #[returns(SpendResponse)]
    Spend { owner: String, day: Option<u64> },
    /// One agent's spend for a UTC day (default today) against its own cap.
    #[returns(AgentSpendResponse)]
    AgentSpend {
        agent_pubkey: String,
        day: Option<u64>,
    },
    /// Admin proposed by ProposeAdmin and not yet accepted.
    #[returns(Option<String>)]
    PendingAdmin {},
    #[returns(Uint128)]
    Vault { owner: String },
    #[returns(Option<Service>)]
    Service { service_id: String },
    #[returns(Option<Receipt>)]
    Receipt { service_id: String, epoch: u64 },
    #[returns(ReputationView)]
    Reputation { owner: String },
    /// A stored abuse report (0.4.0).
    #[returns(Option<crate::state::Report>)]
    Report { id: u64 },
}

#[cw_serde]
pub struct PrincipalView {
    pub owner: String,
    pub did_hash: String,
    pub attested_until: u64,
    pub bound: bool,
    pub revocation_epoch: u32,
    pub human_daily_cap: Uint128,
    pub bond: Uint128,
    pub created_at: u64,
    pub revocations: u32,
    pub agent_count: u32,
}

#[cw_serde]
pub struct AgentView {
    pub agent_pubkey: String,
    pub owner: String,
    pub did_hash: String,
    pub label: String,
    pub scopes: Vec<String>,
    pub daily_spend_cap: Uint128,
    pub expiry: u64,
    pub epoch: u32,
    pub principal_epoch: u32,
    pub nonce: u64,
    pub valid: bool,
    /// "revoked" | "epoch" | "expired" | "unbound"
    pub reason: Option<String>,
}

#[cw_serde]
pub struct SpendResponse {
    pub human_spent: Uint128,
    pub human_cap: Uint128,
    pub day: u64,
}

#[cw_serde]
pub struct AgentSpendResponse {
    pub agent_pubkey: String,
    pub owner: String,
    pub spent: Uint128,
    pub cap: Uint128,
    pub day: u64,
}

#[cw_serde]
pub struct ReputationView {
    pub tenure_days: u64,
    pub reports_against: u32,
    pub revocations: u32,
    pub bound: bool,
    pub score: u32,
}
