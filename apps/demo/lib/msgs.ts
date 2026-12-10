/**
 * Contract message builders. Pure functions that apply the contract's own
 * limits up front, so the human sees a clear error before signing anything.
 */
import { fromBaseUnits, generateKey, signRegistration, toBaseUnits, type AgentView, type ExecuteMsg, type NewAgent } from '@pentos/shared';

export const MAX_BATCH = 50;
export const MAX_SCOPES = 16;
export const MAX_LABEL = 32;
export const SCOPE_RE = /^[a-z0-9:_-]{1,32}$/;
export const PUBKEY_RE = /^0[23][0-9a-f]{64}$/;
export const SIG_RE = /^[0-9a-f]{128}$/;
export const PRESET_SCOPES = ['tickets:buy', 'api:read', 'pay'] as const;

export class InputError extends Error {
  constructor(readonly field: string, message: string) {
    super(message);
    this.name = 'InputError';
  }
}

export function parseScopes(input: string | readonly string[]): string[] {
  const list = (typeof input === 'string' ? input.split(/[\s,]+/) : [...input]).map((s) => s.trim()).filter(Boolean);
  const uniq = [...new Set(list)];
  if (uniq.length === 0) throw new InputError('scopes', 'Pick at least one scope');
  if (uniq.length > MAX_SCOPES) throw new InputError('scopes', `At most ${MAX_SCOPES} scopes`);
  for (const s of uniq) if (!SCOPE_RE.test(s)) throw new InputError('scopes', `"${s}" is not a scope: lowercase letters, digits and : _ - only, up to 32`);
  return uniq;
}

/** "0.1" MEC -> base units ("100000" at 6 decimals, "10000000" at 8). Empty means 0. */
export function mecToUmec(display: string, decimals: number, field = 'amount'): string {
  const v = display.trim();
  if (v === '') return '0';
  if (!/^\d+(\.\d+)?$/.test(v)) throw new InputError(field, 'Enter an amount like 0.5');
  try {
    return toBaseUnits(v, decimals).toString();
  } catch (e) {
    throw new InputError(field, (e as Error).message);
  }
}

export function umecToMec(base: string | bigint, decimals: number): string {
  return fromBaseUnits(BigInt(base), decimals);
}

export function positiveUmec(display: string, decimals: number, field = 'amount'): string {
  const u = mecToUmec(display, decimals, field);
  if (u === '0') throw new InputError(field, 'Amount must be more than 0');
  return u;
}

export function expiryFromDays(days: number, nowSecs: number): number {
  // the contract accepts agent expiries up to 365 days ahead
  if (!Number.isFinite(days) || days <= 0 || days > 365) throw new InputError('expiry', 'Expiry must be 1 to 365 days');
  return nowSecs + Math.round(days * 86400);
}

export function checkLabel(label: string): string {
  const l = label.trim();
  if (!l) throw new InputError('label', 'Give the agent a label');
  // the contract rejects "|" in any stored field (PipeInField) and counts characters, not UTF-16 units
  if (l.includes('|')) throw new InputError('label', 'Labels cannot contain the | character');
  if ([...l].length > MAX_LABEL) throw new InputError('label', `Label is at most ${MAX_LABEL} characters`);
  return l;
}

export interface AgentDraft {
  label: string;
  scopes: string[];
  dailyCapUmec: string;
  expiry: number;
}

export interface GeneratedAgent {
  label: string;
  agent_pubkey: string;
  private_key: string;
}

/** Batch labels: "bot" x3 -> bot-01, bot-02, bot-03 (kept within 32 chars). */
export function batchLabels(base: string, n: number): string[] {
  if (n === 1) return [checkLabel(base)];
  const width = String(n).length < 2 ? 2 : String(n).length;
  const stem = checkLabel(base).slice(0, MAX_LABEL - width - 1);
  return Array.from({ length: n }, (_, i) => `${stem}-${String(i + 1).padStart(width, '0')}`);
}

/** Who registers where: every agent key signs this (proof of possession, RegisterAgents). */
export interface RegisterContext {
  chainId: string;
  contract: string;
  /** the connected wallet address that sends RegisterAgents */
  owner: string;
}

/**
 * Keys are generated in the browser; only public keys and each key's
 * registration signature go on-chain.
 */
export function generateAgents(
  draft: AgentDraft,
  count: number,
  ctx: RegisterContext,
  keygen: () => { privateKeyHex: string; pubkeyHex: string } = generateKey,
): { keys: GeneratedAgent[]; msg: ExecuteMsg } {
  if (!Number.isInteger(count) || count < 1 || count > MAX_BATCH) throw new InputError('count', `Create 1 to ${MAX_BATCH} agents at a time`);
  const labels = batchLabels(draft.label, count);
  const keys = labels.map((label) => {
    const k = keygen();
    return { label, agent_pubkey: k.pubkeyHex, private_key: k.privateKeyHex };
  });
  return {
    keys,
    msg: registerAgentsMsg(
      keys.map((k) => ({ ...draft, label: k.label, pubkey: k.agent_pubkey, sig: signRegistration(k.private_key, ctx) })),
    ),
  };
}

export function registerAgentsMsg(agents: Array<AgentDraft & { pubkey: string; sig: string }>): ExecuteMsg {
  if (agents.length < 1 || agents.length > MAX_BATCH) throw new InputError('count', `Register 1 to ${MAX_BATCH} agents per transaction`);
  const seen = new Set<string>();
  const list: NewAgent[] = agents.map((a) => {
    const pk = a.pubkey.toLowerCase();
    if (!PUBKEY_RE.test(pk)) throw new InputError('pubkey', 'Not a compressed secp256k1 public key');
    if (seen.has(pk)) throw new InputError('pubkey', 'Duplicate public key in batch');
    seen.add(pk);
    if (!SIG_RE.test(a.sig)) throw new InputError('sig', 'Missing registration signature from the agent key');
    return {
      agent_pubkey: pk,
      label: checkLabel(a.label),
      scopes: parseScopes(a.scopes),
      daily_spend_cap: a.dailyCapUmec,
      expiry: a.expiry,
      sig: a.sig,
    };
  });
  return { register_agents: { agents: list } };
}

/** Only fields that changed are sent; returns null when nothing changed. */
export function updateAgentMsg(
  current: AgentView,
  next: { label?: string; scopes?: string[]; dailyCapUmec?: string; expiry?: number },
): ExecuteMsg | null {
  const u: { agent_pubkey: string; label?: string; scopes?: string[]; daily_spend_cap?: string; expiry?: number } = {
    agent_pubkey: current.agent_pubkey,
  };
  if (next.label !== undefined && checkLabel(next.label) !== current.label) u.label = checkLabel(next.label);
  if (next.scopes !== undefined) {
    const s = parseScopes(next.scopes);
    if (s.join(',') !== current.scopes.join(',')) u.scopes = s;
  }
  if (next.dailyCapUmec !== undefined && next.dailyCapUmec !== current.daily_spend_cap) u.daily_spend_cap = next.dailyCapUmec;
  if (next.expiry !== undefined && next.expiry !== current.expiry) u.expiry = next.expiry;
  if (Object.keys(u).length === 1) return null;
  return { update_agent: u } as ExecuteMsg;
}

export const revokeAgentMsg = (pubkey: string): ExecuteMsg => ({ revoke_agent: { agent_pubkey: pubkey } });
export const revokeAllMsg = (): ExecuteMsg => ({ revoke_all: {} });
export const depositMsg = (): ExecuteMsg => ({ deposit: {} });
export const withdrawMsg = (umec: string): ExecuteMsg => ({ withdraw: { amount: umec } });
export const setHumanCapMsg = (umec: string): ExecuteMsg => ({ set_human_cap: { daily_cap: umec } });

export interface Attestation {
  address: string;
  did_hash: string;
  expiry: number;
  sig: string;
}

/** BindPrincipal for a new binding, RefreshBinding when this did_hash is already bound here. */
export function bindMsg(att: Attestation, current: { did_hash: string; bound: boolean } | null): ExecuteMsg {
  if (current && current.did_hash === att.did_hash) {
    return { refresh_binding: { expiry: att.expiry, attestor_sig: att.sig } };
  }
  return { bind_principal: { did_hash: att.did_hash, expiry: att.expiry, attestor_sig: att.sig } };
}

export type AgentStatus = 'active' | 'revoked' | 'expired' | 'epoch' | 'unbound';
export const agentStatus = (a: AgentView): AgentStatus => (a.valid ? 'active' : ((a.reason as AgentStatus | null) ?? 'revoked'));

export const shortKey = (k: string, n = 6) => (k.length <= 2 * n + 1 ? k : `${k.slice(0, n)}…${k.slice(-n)}`);

/** agents.json for download, in the format the swarm runner and the SDK read. */
export function agentsFile(keys: GeneratedAgent[], meta: { chainId: string; contract: string; owner: string }): string {
  return JSON.stringify(
    {
      pentos: '1',
      chain_id: meta.chainId,
      contract: meta.contract,
      owner: meta.owner,
      created_at: new Date().toISOString(),
      agents: keys,
    },
    null,
    2,
  );
}
