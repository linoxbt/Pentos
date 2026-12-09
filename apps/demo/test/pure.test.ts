import { describe, expect, it } from 'vitest';
import { nextDelay } from '@/lib/use-live';
import { proofResponseState } from '@/lib/proof';
import { explorerTxUrl } from '@/lib/explorer';
import { RUN1, plan, replayFrame } from '@/lib/replay';
import { agentViewProblem, agentsFileProblem, chainSlug, envFileName, humanPlan, runsFileFor } from '@/scripts/run-env';
import { SECURITY_HEADERS, buildCsp } from '@/next.config';

describe('polling (P1)', () => {
  const o = { fastMs: 400, idleMs: 2000, maxBackoffMs: 10_000 };
  it('fast while active, slow when idle, exponential backoff capped on errors', () => {
    expect(nextDelay(o, { active: true, errors: 0 })).toBe(400);
    expect(nextDelay(o, { active: false, errors: 0 })).toBe(2000);
    expect([1, 2, 3, 4, 5, 9].map((errors) => nextDelay(o, { active: true, errors }))).toEqual([1000, 2000, 4000, 8000, 10_000, 10_000]);
  });
});

describe('proof states (B11)', () => {
  const ctx = { epoch: 7, humans: 2, totalUnits: 4 };
  it('only an explicit no-usage answer is good news', () => {
    expect(proofResponseState(200, null, ctx)).toBe('verify');
    expect(proofResponseState(404, { error: 'no_usage_in_epoch' }, ctx)).toMatchObject({ tone: 'ok' });
    expect(proofResponseState(404, { error: 'no_proof' }, ctx)).toMatchObject({ tone: 'neutral', text: expect.stringMatching(/^Proof unavailable/) });
    expect(proofResponseState(404, null, ctx)).toMatchObject({ tone: 'neutral' });
    expect(proofResponseState(503, { error: 'not_configured' }, ctx)).toMatchObject({ tone: 'neutral', text: expect.stringContaining('503') });
    expect(proofResponseState('network_error', null, ctx)).toMatchObject({ tone: 'neutral' });
  });
});

describe('explorer links', () => {
  it('one format for {hash} templates and prefixes', () => {
    expect(explorerTxUrl('https://x/tx/{hash}', 'AB')).toBe('https://x/tx/AB');
    expect(explorerTxUrl('https://x/tx/', 'AB')).toBe('https://x/tx/AB');
    expect(explorerTxUrl('', 'AB')).toBeNull();
    expect(explorerTxUrl(undefined, 'AB')).toBeNull();
  });
});

describe('recorded run replay (M4)', () => {
  it('ends with the recorded numbers: Mode B 2 ok / 48 refused, 4 sold, all 50 killed in kill_all ms', () => {
    const p = plan(RUN1);
    const mid = replayFrame(6500, RUN1, p).snap; // after Mode B, before the teammate
    expect(mid.mode).toBe('B');
    expect(mid.cells.filter((c) => c?.ok)).toHaveLength(2);
    expect(mid.cells.filter((c) => c && c.reason === 'human_quota_exhausted')).toHaveLength(48);
    const modeA = replayFrame(4000, RUN1, p).snap;
    expect(modeA).toMatchObject({ mode: 'A', sold: 20 });
    const end = replayFrame(p.end, RUN1, p);
    expect(end.done).toBe(true);
    expect(end.snap.sold).toBe(4);
    expect(end.snap.kill).toMatchObject({ done: true, refused: 50, allMs: RUN1.timings_ms.kill_all, firstMs: RUN1.timings_ms.kill_first });
    expect(end.snap.cells.every((c) => c && !c.ok && c.reason === 'epoch')).toBe(true);
    expect(end.snap.chain).toBe(false);
  });
});

describe('run env and records (M3)', () => {
  it('env file from PENTOS_ENV_FILE, default .env.devnet', () => {
    expect(envFileName({})).toBe('.env.devnet');
    expect(envFileName({ PENTOS_ENV_FILE: '.env.mehub' })).toBe('.env.mehub');
    expect(envFileName({ PENTOS_ENV_FILE: '  ' })).toBe('.env.devnet');
  });
  it('run records are named after the chain; the devnet keeps devnet-runs.json', () => {
    expect(chainSlug('pentos-devnet-1')).toBe('devnet');
    expect(runsFileFor('pentos-devnet-1')).toBe('deployments/devnet-runs.json');
    expect(runsFileFor('pentos-devnet')).toBe('deployments/devnet-runs.json');
    expect(runsFileFor('mechain_1000-1')).toBe('deployments/mechain-1000-1-runs.json');
    expect(() => chainSlug('')).toThrow();
    expect(() => chainSlug('///')).toThrow();
  });
  it('humans: fresh on the devnet, given mnemonics required on ME Hub', () => {
    expect(humanPlan({ PENTOS_CHAIN_ID: 'pentos-devnet-1' })).toEqual({ kind: 'fresh' });
    expect(humanPlan({ PENTOS_CHAIN_ID: 'pentos-devnet-1', HUMAN_MNEMONIC: 'a', HUMAN2_MNEMONIC: 'b' })).toEqual({ kind: 'given', human: 'a', teammate: 'b' });
    expect(() => humanPlan({ PENTOS_CHAIN_ID: 'mechain_1000-1' })).toThrow(/HUMAN_MNEMONIC and HUMAN2_MNEMONIC/);
    expect(() => humanPlan({ PENTOS_CHAIN_ID: 'mechain_1000-1', HUMAN_MNEMONIC: 'a' })).toThrow();
    expect(() => humanPlan({ PENTOS_CHAIN_ID: 'pentos-devnet-1', HUMAN_MNEMONIC: 'a' })).toThrow(/both/);
  });
  it('agents.json checks (M5)', () => {
    const key = { label: 'a1', agent_pubkey: `02${'a'.repeat(64)}`, private_key: 'b'.repeat(64) };
    const f = { pentos: '1', chain_id: 'c', contract: 'k', owner: 'me1o', agents: [key, { ...key, label: 'a2' }] };
    const want = { chainId: 'c', contract: 'k', n: 2 };
    expect(agentsFileProblem(f, want)).toBeNull();
    expect(agentsFileProblem(null, want)).toBe('not found');
    expect(agentsFileProblem({ pentos: 'invalid' }, want)).toMatch(/not a Pentos/);
    expect(agentsFileProblem(f, { ...want, n: 3 })).toMatch(/3 needed/);
    expect(agentsFileProblem(f, { ...want, contract: 'other' })).toMatch(/contract/);
    expect(agentsFileProblem(f, { ...want, chainId: 'other' })).toMatch(/chain/);
    expect(agentsFileProblem(f, { ...want, owner: 'me1x' })).toMatch(/owned by/);
    expect(agentsFileProblem({ ...f, agents: [{ ...key, private_key: 'xyz' }, key] }, want)).toMatch(/valid key pair/);

    const v = { valid: true, scopes: ['tickets:buy', 'api:read'], owner: 'me1o' };
    expect(agentViewProblem(null, { scopes: ['tickets:buy'] })).toMatch(/not registered/);
    expect(agentViewProblem(v, { scopes: ['tickets:buy'] })).toBeNull();
    expect(agentViewProblem(v, { scopes: ['tickets:buy', 'pay'] })).toBe('missing scope pay');
    expect(agentViewProblem({ ...v, valid: false, reason: 'revoked' }, { scopes: [] })).toMatch(/revoked/);
    expect(agentViewProblem(v, { scopes: [], owner: 'me1x' })).toMatch(/owned by/);
  });
});

describe('security headers (S10)', () => {
  it('CSP allows the configured chain endpoints and nothing framing the app', () => {
    const csp = buildCsp(
      {
        NEXT_PUBLIC_PENTOS_RPC: 'https://rpc.example.org:443/',
        NEXT_PUBLIC_PENTOS_REST: 'https://rest.example.org',
        NEXT_PUBLIC_PENTOS_ATTESTOR_URL: 'https://att.example.org/v1',
        NEXT_PUBLIC_PENTOS_SERVICES: 'https://a.example.org, https://b.example.org',
      },
      false,
    );
    const dir = (n: string) => csp.split(';').map((d) => d.trim()).find((d) => d.startsWith(`${n} `)) ?? '';
    expect(dir('default-src')).toBe("default-src 'self'");
    expect(dir('frame-ancestors')).toBe("frame-ancestors 'none'");
    expect(dir('connect-src')).toContain('https://rpc.example.org');
    expect(dir('connect-src')).toContain('wss://rpc.example.org');
    expect(dir('connect-src')).toContain('https://rest.example.org');
    expect(dir('connect-src')).toContain('https://att.example.org');
    expect(dir('connect-src')).toContain('https://b.example.org');
    expect(dir('script-src')).not.toContain('unsafe-eval');
    expect(buildCsp({}, true)).toContain('unsafe-eval');
    const h = Object.fromEntries(SECURITY_HEADERS({}).map((x) => [x.key, x.value]));
    expect(h).toMatchObject({ 'X-Frame-Options': 'DENY', 'Referrer-Policy': 'no-referrer', 'X-Content-Type-Options': 'nosniff' });
    expect(h['Permissions-Policy']).toContain('camera=()');
  });
});
