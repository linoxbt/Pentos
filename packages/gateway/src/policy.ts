import canonicalize from 'canonicalize';
import { sha256Hex, type Policy, type PolicyWindow } from '@pentos/shared';

export const WINDOW_SECS: Record<PolicyWindow, number> = { '1m': 60, '1h': 3600, '1d': 86400 };

export class PolicyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PolicyError';
  }
}

export class PolicyHashMismatchError extends Error {
  constructor(
    readonly local: string,
    readonly onChain: string,
    readonly serviceId: string,
  ) {
    super(
      `policy hash mismatch for service "${serviceId}": local ${local} != on-chain ${onChain}. ` +
        `Run UpdatePolicy with the new hash, or deploy the policy that is registered.`,
    );
    this.name = 'PolicyHashMismatchError';
  }
}

/** RFC 8785 (JCS) canonical JSON: sorted keys, no whitespace. */
export function canonicalPolicyJson(policy: Policy): string {
  const s = canonicalize(policy);
  if (s === undefined) throw new PolicyError('policy is not serialisable');
  return s;
}

/** policy_hash = sha256(canonical_json(policy)), lowercase hex (spec 11.3). */
export function policyHash(policy: Policy): string {
  return sha256Hex(canonicalPolicyJson(policy));
}

const ROUTE_KEY = /^(GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS) (\/[^\s?#]*)$/;
/** Same rules as the contract's scopes and service ids, so a policy can always be registered. */
const SCOPE = /^[a-z0-9:_-]{1,32}$/;
const SERVICE_ID = /^[a-z0-9-]{3,48}$/;

function checkLimit(name: string, v: unknown, optional = false): void {
  if (v === undefined && optional) return;
  const l = v as { window?: unknown; units?: unknown };
  if (!l || typeof l !== 'object') throw new PolicyError(`${name} must be an object`);
  if (!(typeof l.window === 'string' && l.window in WINDOW_SECS)) {
    throw new PolicyError(`${name}.window must be one of 1m, 1h, 1d`);
  }
  if (!Number.isSafeInteger(l.units) || (l.units as number) < 0) {
    throw new PolicyError(`${name}.units must be a non-negative integer`);
  }
}

/** Validate a policy object (spec 11.3). Throws PolicyError with the first problem found. */
export function validatePolicy(p: unknown): Policy {
  const policy = p as Policy;
  if (!policy || typeof policy !== 'object') throw new PolicyError('policy must be an object');
  if (policy.pentos !== '1') throw new PolicyError('policy.pentos must be "1"');
  if (typeof policy.service_id !== 'string' || !SERVICE_ID.test(policy.service_id)) {
    throw new PolicyError('policy.service_id must be 3-48 chars of a-z, 0-9 or - (contract rule)');
  }
  if (!policy.routes || typeof policy.routes !== 'object' || Object.keys(policy.routes).length === 0) {
    throw new PolicyError('policy.routes must have at least one route');
  }
  for (const [key, r] of Object.entries(policy.routes)) {
    if (!ROUTE_KEY.test(key)) throw new PolicyError(`route "${key}" must look like "POST /path"`);
    if (!r || typeof r.scope !== 'string' || !SCOPE.test(r.scope)) {
      throw new PolicyError(`route "${key}" needs a scope`);
    }
    if (!Number.isSafeInteger(r.cost) || r.cost < 0) {
      throw new PolicyError(`route "${key}" cost must be a non-negative integer`);
    }
  }
  checkLimit('per_human', policy.per_human);
  checkLimit('per_agent', policy.per_agent, true);
  if (!Number.isSafeInteger(policy.min_reputation) || policy.min_reputation < 0 || policy.min_reputation > 1000) {
    throw new PolicyError('min_reputation must be an integer 0..1000');
  }
  if (typeof policy.require_bound !== 'boolean') throw new PolicyError('require_bound must be a boolean');
  return policy;
}

export interface CompiledRoute {
  key: string;
  method: string;
  scope: string;
  cost: number;
  match: (path: string) => boolean;
}

/**
 * Route keys are "METHOD /path". A segment ":name" matches any one segment and a
 * trailing "/*" matches any suffix. Exact routes win over patterns; otherwise the
 * first declared match wins.
 */
export function compileRoutes(policy: Policy): CompiledRoute[] {
  const routes = Object.entries(policy.routes).map(([key, r]) => {
    const [method, pattern] = key.split(' ') as [string, string];
    const wildcard = pattern.endsWith('/*');
    const segs = (wildcard ? pattern.slice(0, -2) : pattern).split('/').filter(Boolean).map((s) => (s.startsWith(':') ? s : s.toLowerCase()));
    const exact = !wildcard && !segs.some((s) => s.startsWith(':'));
    // Static segments match case-insensitively: if the framework routes
    // /events/VIP to the /events/vip handler (Express does by default), the
    // policy must charge and scope it as /events/vip too. A case-sensitive
    // router can then only be stricter than the policy, never looser.
    const match = (path: string) => {
      const parts = path.split('/').filter(Boolean);
      if (wildcard ? parts.length < segs.length : parts.length !== segs.length) return false;
      return segs.every((s, i) => s.startsWith(':') || s === parts[i]!.toLowerCase());
    };
    return { key, method, scope: r.scope, cost: r.cost, match, exact };
  });
  return [...routes.filter((r) => r.exact), ...routes.filter((r) => !r.exact)];
}

export function findRoute(routes: CompiledRoute[], method: string, path: string): CompiledRoute | undefined {
  const m = method.toUpperCase();
  return routes.find((r) => r.method === m && r.match(path));
}

/** Window start = floor(now / len) * len (spec 11.3). */
export function windowStart(nowSecs: number, window: PolicyWindow): number {
  const len = WINDOW_SECS[window];
  return Math.floor(nowSecs / len) * len;
}
