/**
 * Pure helpers shared by the e2e run, the swarm and the console smoke test: which env
 * file to read, where run records go, which humans to use, and whether an agents.json
 * fits the swarm. No I/O here, so they are unit-tested (test/run-env.test.ts).
 */

/** The env file under the repo root: PENTOS_ENV_FILE, else .env.devnet. */
export function envFileName(env: Record<string, string | undefined> = process.env): string {
  const f = env.PENTOS_ENV_FILE?.trim();
  return f ? f : '.env.devnet';
}

export const isMeHub = (chainId: string) => /^mechain_/.test(chainId);

/**
 * Short name of a chain for file names. The local devnet (scripts/devnet.sh, default
 * chain id pentos-devnet-1) is "devnet", so its records stay in devnet-runs.json.
 */
export function chainSlug(chainId: string): string {
  if (!chainId) throw new Error('PENTOS_CHAIN_ID is not set');
  if (/^pentos-devnet(-\d+)?$/.test(chainId)) return 'devnet';
  const slug = chainId
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  if (!slug) throw new Error(`cannot name a file after chain id "${chainId}"`);
  return slug;
}

/** deployments/<slug>-runs.json, relative to the repo root. */
export const runsFileFor = (chainId: string) => `deployments/${chainSlug(chainId)}-runs.json`;

export type HumanPlan = { kind: 'fresh' } | { kind: 'given'; human: string; teammate: string };

/**
 * Who plays the humans. On ME Hub (chain id mechain_*) a new wallet has no ME ID, so the
 * runs need pre-bound humans: HUMAN_MNEMONIC and HUMAN2_MNEMONIC. Elsewhere both may be
 * given to reuse humans, or neither for fresh devnet wallets each run.
 */
export function humanPlan(env: Record<string, string | undefined>): HumanPlan {
  const h1 = env.HUMAN_MNEMONIC?.trim();
  const h2 = env.HUMAN2_MNEMONIC?.trim();
  if (h1 && h2) return { kind: 'given', human: h1, teammate: h2 };
  if (isMeHub(env.PENTOS_CHAIN_ID ?? '')) {
    throw new Error(
      'On ME Hub the runs need two humans that already have an ME ID: set HUMAN_MNEMONIC and HUMAN2_MNEMONIC (fresh wallets cannot bind there)',
    );
  }
  if (h1 || h2) throw new Error('set both HUMAN_MNEMONIC and HUMAN2_MNEMONIC, or neither (fresh devnet humans)');
  return { kind: 'fresh' };
}

export interface AgentsFileShape {
  pentos?: string;
  chain_id?: string;
  contract?: string;
  owner?: string;
  agents?: Array<{ label?: string; agent_pubkey?: string; private_key?: string }>;
}

/**
 * Static checks on an agents.json before using it (the on-chain check comes after).
 * Returns why it does not fit, or null.
 */
export function agentsFileProblem(f: AgentsFileShape | null, want: { chainId: string; contract: string; n: number; owner?: string }): string | null {
  if (!f) return 'not found';
  if (f.pentos !== '1' || !Array.isArray(f.agents)) return 'not a Pentos agents.json';
  if (f.chain_id && f.chain_id !== want.chainId) return `made for chain ${f.chain_id}, not ${want.chainId}`;
  if (f.contract !== want.contract) return `made for contract ${f.contract ?? '?'}, not ${want.contract}`;
  if (want.owner && f.owner !== want.owner) return `owned by ${f.owner ?? '?'}, not ${want.owner}`;
  if (f.agents.length < want.n) return `has ${f.agents.length} agents, ${want.n} needed`;
  for (const a of f.agents.slice(0, want.n)) {
    if (!a.agent_pubkey || !/^0[23][0-9a-f]{64}$/.test(a.agent_pubkey) || !a.private_key || !/^[0-9a-f]{64}$/.test(a.private_key)) {
      return `agent ${a.label ?? '?'} has no valid key pair`;
    }
  }
  return null;
}

/** Why an on-chain agent view does not fit the swarm, or null. */
export function agentViewProblem(
  v: { valid?: boolean; reason?: string | null; scopes?: string[]; owner?: string } | null,
  want: { scopes: string[]; owner?: string },
): string | null {
  if (!v) return 'not registered on-chain';
  if (want.owner && v.owner !== want.owner) return `owned by ${v.owner}`;
  if (!v.valid) return `not valid (${v.reason ?? 'revoked'})`;
  const missing = want.scopes.filter((s) => !(v.scopes ?? []).includes(s));
  return missing.length ? `missing scope ${missing.join(', ')}` : null;
}
