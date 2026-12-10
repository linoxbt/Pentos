/**
 * TypeScript mirrors of the contract's JSON messages and query responses
 * (contracts/pentos/src/msg.rs). Uint128 is a decimal string; u64/u32 are numbers.
 * Regenerate the JSON schema with `pnpm schema` if msg.rs changes.
 */

export type Uint128 = string;

export interface InstantiateMsg {
  admin: string;
  /** base64 of the 33-byte compressed attestor pubkey */
  attestor_pubkey: string;
  denom: string;
  epoch_secs: number;
  bind_ttl_max_secs: number;
  max_agents_per_principal: number;
}

export interface NewAgent {
  agent_pubkey: string;
  label: string;
  scopes: string[];
  daily_spend_cap: Uint128;
  /** unix seconds, at most 365 days ahead */
  expiry: number;
  /** agent key's signature over registerPayload() (proof of possession); use signedNewAgent() */
  sig: string;
}

export type ExecuteMsg =
  | { bind_principal: { did_hash: string; expiry: number; attestor_sig: string } }
  | { refresh_binding: { expiry: number; attestor_sig: string } }
  | { set_human_cap: { daily_cap: Uint128 } }
  | { register_agents: { agents: NewAgent[] } }
  | {
      update_agent: {
        agent_pubkey: string;
        scopes?: string[] | null;
        daily_spend_cap?: Uint128 | null;
        expiry?: number | null;
        label?: string | null;
      };
    }
  | { revoke_agent: { agent_pubkey: string } }
  | { revoke_all: Record<string, never> }
  | { deposit: Record<string, never> }
  | { withdraw: { amount: Uint128 } }
  | {
      pay_signed: {
        agent_pubkey: string;
        to: string;
        amount: Uint128;
        nonce: number;
        expiry: number;
        sig: string;
      };
    }
  | { register_service: { service_id: string; gateway_pubkey: string; policy_hash: string; url: string } }
  | {
      update_policy: {
        service_id: string;
        policy_hash: string;
        gateway_pubkey?: string | null;
        url?: string | null;
      };
    }
  | {
      submit_receipt: {
        service_id: string;
        epoch: number;
        merkle_root: string;
        total_units: number;
        humans: number;
      };
    }
  | {
      /** admin only. The expect_* pins (0.4.0) refuse with ServiceChanged if the service changed since the admin checked it. */
      verify_service: {
        service_id: string;
        verified: boolean;
        expect_gateway_pubkey?: string | null;
        expect_url?: string | null;
        expect_policy_hash?: string | null;
      };
    }
  /** admin only (0.4.0): undo a report; a counted one gives its strike back */
  | { void_report: { id: number } }
  /** admin only (0.4.0): lift the ban Unbind put on (did_hash, addr) */
  | { allow_rebind: { did_hash: string; addr: string } }
  | { report: { service_id: string; agent_pubkey: string; evidence_hash: string } }
  | { post_bond: Record<string, never> }
  | { withdraw_bond: { amount: Uint128 } }
  | {
      /** epoch_secs is fixed at instantiate */
      update_config: {
        attestor_pubkey?: string | null;
        /** 1..=604800 */
        bind_ttl_max_secs?: number | null;
        /** 1..=1000 */
        max_agents_per_principal?: number | null;
      };
    }
  | { propose_admin: { new_admin: string } }
  | { accept_admin: Record<string, never> }
  /** admin only: free a DID and detach its principal */
  | { unbind: { did_hash: string } };

export type QueryMsg =
  | { config: Record<string, never> }
  | { principal: { owner: string } }
  | { principal_by_did: { did_hash: string } }
  | { agent: { agent_pubkey: string } }
  | { agents_of: { owner: string; start_after?: string | null; limit?: number | null } }
  | { spend: { owner: string; day?: number | null } }
  | { agent_spend: { agent_pubkey: string; day?: number | null } }
  | { pending_admin: Record<string, never> }
  | { vault: { owner: string } }
  | { service: { service_id: string } }
  | { receipt: { service_id: string; epoch: number } }
  | { reputation: { owner: string } }
  /** 0.4.0 */
  | { report: { id: number } };

export interface ConfigResponse {
  admin: string;
  attestor_pubkey: string;
  denom: string;
  epoch_secs: number;
  bind_ttl_max_secs: number;
  max_agents_per_principal: number;
}

export interface PrincipalView {
  owner: string;
  did_hash: string;
  attested_until: number;
  bound: boolean;
  revocation_epoch: number;
  human_daily_cap: Uint128;
  bond: Uint128;
  created_at: number;
  revocations: number;
  agent_count: number;
}

export type AgentInvalidReason = 'revoked' | 'epoch' | 'expired' | 'unbound';

export interface AgentView {
  agent_pubkey: string;
  owner: string;
  did_hash: string;
  label: string;
  scopes: string[];
  daily_spend_cap: Uint128;
  expiry: number;
  epoch: number;
  principal_epoch: number;
  nonce: number;
  valid: boolean;
  reason: AgentInvalidReason | null;
}

export interface SpendResponse {
  human_spent: Uint128;
  human_cap: Uint128;
  day: number;
}

export interface AgentSpendResponse {
  agent_pubkey: string;
  owner: string;
  spent: Uint128;
  cap: Uint128;
  day: number;
}

export interface ServiceView {
  operator: string;
  gateway_pubkey: string;
  policy_hash: string;
  url: string;
  /** only verified services' reports affect reputation */
  verified: boolean;
}

/** A stored abuse report (QueryMsg report, 0.4.0). */
export interface ReportView {
  service_id: string;
  agent: string;
  owner: string;
  evidence_hash: string;
  /** nanoseconds since epoch, as a string (cosmwasm Timestamp) */
  at: string;
  /** empty on reports filed before 0.4.0 */
  did_hash: string;
  /** null on reports filed before 0.4.0 */
  counted: boolean | null;
  voided: boolean;
}

export interface ReceiptView {
  merkle_root: string;
  total_units: number;
  humans: number;
  /** nanoseconds since epoch, as a string (cosmwasm Timestamp) */
  posted_at: string;
}

export interface ReputationView {
  tenure_days: number;
  reports_against: number;
  revocations: number;
  bound: boolean;
  score: number;
}

/** Contract error names (spec 8.8 plus AddressAlreadyBound, InvalidField, InsufficientBond). */
export const CONTRACT_ERRORS = [
  'Unauthorized',
  'InvalidSignature',
  'AttestationExpired',
  'DidAlreadyBound',
  'AddressAlreadyBound',
  'NotBound',
  'AgentExists',
  'AgentNotFound',
  'AgentInvalid',
  'TooManyAgents',
  'BatchTooLarge',
  'InvalidScope',
  'InvalidPubkey',
  'InvalidField',
  'BadNonce',
  'IntentExpired',
  'AgentCapExceeded',
  'HumanCapExceeded',
  'InsufficientVault',
  'InsufficientBond',
  'WrongDenom',
  'ServiceExists',
  'ServiceNotFound',
  'ReceiptExists',
  'FutureEpoch',
  'PipeInField',
  'NonPayable',
  'EmptyBatch',
  'InvalidMigration',
  'DidUnbound',
  'ReportNotFound',
  'ReportVoided',
  'NotUnbound',
  'ServiceChanged',
] as const;
export type ContractErrorName = (typeof CONTRACT_ERRORS)[number];

/** Pull the contract error name out of a simulation / broadcast failure log. */
export function parseContractError(log: string): ContractErrorName | undefined {
  return CONTRACT_ERRORS.find((name) => new RegExp(`\\b${name}\\b`).test(log));
}

/** Gateway error codes (spec 11.8). */
export const GATEWAY_ERRORS = {
  missing_headers: 401,
  /** the path is not in canonical origin form, so routing could differ from the policy match */
  non_canonical_path: 400,
  stale_request: 401,
  replayed: 401,
  bad_signature: 401,
  unknown_agent: 401,
  revoked: 401,
  expired: 401,
  epoch: 401,
  principal_unbound: 403,
  scope_denied: 403,
  low_reputation: 403,
  route_not_in_policy: 404,
  human_quota_exhausted: 429,
  agent_quota_exhausted: 429,
  registry_unavailable: 503,
} as const;
export type GatewayErrorCode = keyof typeof GATEWAY_ERRORS;

export interface GatewayError {
  error: GatewayErrorCode;
  remaining?: number;
  resets_at?: number;
  /** did_hash prefix only */
  principal?: string;
  agent?: string;
  docs?: string;
}

export const PENTOS_HEADERS = {
  agent: 'X-Pentos-Agent',
  ts: 'X-Pentos-Ts',
  nonce: 'X-Pentos-Nonce',
  sig: 'X-Pentos-Sig',
  remaining: 'X-Pentos-Remaining',
  resetsAt: 'X-Pentos-Resets-At',
  principal: 'X-Pentos-Principal',
} as const;

export type PolicyWindow = '1m' | '1h' | '1d';

export interface Policy {
  pentos: '1';
  service_id: string;
  routes: Record<string, { scope: string; cost: number }>;
  per_human: { window: PolicyWindow; units: number };
  per_agent?: { window: PolicyWindow; units: number };
  min_reputation: number;
  require_bound: boolean;
}

export interface Discovery {
  pentos: '1';
  service_id: string;
  chain_id: string;
  contract: string;
  policy_hash: string;
  policy: Policy;
  gateway_pubkey: string;
}
