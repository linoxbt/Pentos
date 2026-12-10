/**
 * End to end (spec 21): the full demo script, three times in a row, with assertions,
 * and run records written to deployments/<chain>-runs.json (devnet-runs.json on the
 * local devnet; the chain comes from PENTOS_CHAIN_ID).
 *
 *   pnpm --filter @pentos/demo e2e            # 3 runs on the env in PENTOS_ENV_FILE (default .env.devnet)
 *   E2E_RUNS=1 pnpm --filter @pentos/demo e2e
 *
 * Humans: on the devnet each run funds a fresh human and teammate. Set HUMAN_MNEMONIC and
 * HUMAN2_MNEMONIC to reuse two humans instead; on ME Hub (chain id mechain_*) they are
 * required, because a fresh wallet has no ME ID there. Already-bound humans are not bound again.
 *
 * Each run registers its own service (and verifies it) and 50 new agents, so the runs
 * are independent and must match exactly:
 *   Mode A sells 20 of 20 to 50 API keys; Mode B sells 2 and refuses 48 with
 *   human_quota_exhausted; the teammate still gets 2; an MCP agent is refused at the
 *   human's limit; 10 of 50 pays land under a 0.1 MEC cap (40 HumanCapExceeded);
 *   scraping x3 files a counted Report (500 -> 400; -100 for reused humans); the epoch receipt includes the
 *   human and the proof verifies on-chain; RevokeAll refuses all 50 agents in < 5 s.
 */
import { cometClient } from '@pentos/shared';
import { CosmWasmClient } from '@cosmjs/cosmwasm-stargate';
import { config as loadEnv } from 'dotenv';
import { spawn, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { createRequire } from 'node:module';
import { mkdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createPentosMcpServer } from '@pentos/mcp';
import type { Policy } from '@pentos/shared';
import { registerService } from '../../../scripts/register-service';
import { envFileName, humanPlan, runsFileFor } from './run-env';
import {
  Demo,
  actKill,
  actModeA,
  actModeB,
  actPay,
  actReceipt,
  actScrape,
  agentsFor,
  ensureBound,
  freshHuman,
  humanFrom,
  mec,
  registerAgents,
  type Env,
  type Human,
} from './swarm-lib';

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, '../../..');
const demoDir = resolve(here, '..');
loadEnv({ path: resolve(root, envFileName()), quiet: true });
const env = process.env as unknown as Env & Record<string, string>;
const PLAN = humanPlan(process.env);
/** MEC to base units on this chain */
const M = (display: string) => mec(env, display);
const RUNS = Number(process.env.E2E_RUNS ?? 3);
const SHOTS = resolve(demoDir, '.runs');
const RELAYER_PORT = 8796;
/** the contract's epoch_secs, read at start (receipts are per epoch) */
let EPOCH_SECS = 600;
const procs: ChildProcess[] = [];
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const say = (...a: unknown[]) => console.log('[e2e]', ...a);

function run(cmd: string, args: string[], extra: Record<string, string>, cwd: string, name: string): ChildProcess {
  const p = spawn(cmd, args, { cwd, env: { ...process.env, ...extra }, stdio: ['ignore', 'pipe', 'pipe'] });
  let tail = '';
  const keep = (d: Buffer) => (tail = (tail + d.toString()).slice(-6000));
  p.stdout!.on('data', keep);
  p.stderr!.on('data', keep);
  p.on('exit', (code, sig) => {
    if (code && sig !== 'SIGTERM') console.error(`[${name}] exited ${code}\n${tail}`);
  });
  (p as ChildProcess & { tail: () => string }).tail = () => tail;
  procs.push(p);
  return p;
}

async function waitFor(url: string, ok: (r: Response) => boolean | Promise<boolean>, ms = 90_000) {
  const t0 = Date.now();
  let last = '';
  while (Date.now() - t0 < ms) {
    try {
      const r = await fetch(url);
      if (await ok(r.clone())) return;
      last = `HTTP ${r.status} ${(await r.text()).slice(0, 200)}`;
    } catch (e) {
      last = (e as Error).message;
    }
    await sleep(300);
  }
  throw new Error(`timeout waiting for ${url}: ${last}`);
}

function expect(cond: unknown, what: string, got?: unknown): void {
  if (!cond) throw new Error(`assertion failed: ${what}${got === undefined ? '' : ` (got ${JSON.stringify(got)})`}`);
}

interface RunRecord {
  run: number;
  service_id: string;
  human: string;
  outcome: Record<string, unknown>;
  timings_ms: Record<string, number | null>;
  txs: Record<string, string | undefined>;
}

async function mcpRefusal(agentKey: string, base: string) {
  const { PentosAgent } = await import('@pentos/agent');
  const agent = PentosAgent.fromKey(agentKey, { rpc: env.PENTOS_RPC, contract: env.PENTOS_CONTRACT, chainId: env.PENTOS_CHAIN_ID });
  const server = createPentosMcpServer({ agent, allowedHosts: [new URL(base).host] });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await server.connect(st);
  const client = new Client({ name: 'e2e-claude-stand-in', version: '0' });
  await client.connect(ct);
  const who = (await client.callTool({ name: 'pentos_whoami', arguments: {} })) as { structuredContent?: { valid?: boolean } };
  const r = (await client.callTool({ name: 'pentos_fetch', arguments: { url: `${base}/tickets`, method: 'POST', body: '{}' } })) as {
    structuredContent?: { status?: number; pentos_error?: { code?: string } };
  };
  await client.close();
  return { valid: who.structuredContent?.valid, status: r.structuredContent?.status, code: r.structuredContent?.pentos_error?.code };
}

async function oneRun(i: number, deployer: Human | null, policy: Policy, page: any): Promise<RunRecord> {
  const serviceId = `ticketdrop-e2e-${Date.now().toString(36)}-${i}`;
  const port = 3200 + i;
  const base = `http://127.0.0.1:${port}`;
  const token = randomBytes(16).toString('hex');
  const reg = await registerService({
    rpc: env.PENTOS_RPC,
    contract: env.PENTOS_CONTRACT,
    prefix: env.PENTOS_PREFIX,
    gasPrice: env.PENTOS_GAS_PRICE,
    operatorMnemonic: env.OPERATOR_MNEMONIC!,
    adminMnemonic: env.DEPLOYER_MNEMONIC,
    policy: { ...policy, service_id: serviceId },
    url: base,
    verify: true,
  });
  say(`run ${i}: service ${serviceId} registered and verified`);

  const server = run(
    'pnpm',
    ['exec', 'next', 'start', '-p', String(port), '-H', '127.0.0.1'],
    {
      DEMO_SERVICE_ID: serviceId,
      DEMO_ADMIN_TOKEN: token,
      DEMO_AUTO_RECEIPTS: '0',
      // one local next start: the in-memory store is fine here (production builds refuse it otherwise)
      DEMO_ALLOW_MEMORY_STORE: '1',
      PENTOS_EPOCH_SECS: String(EPOCH_SECS),
      PENTOS_EXPLORER_TX_URL: env.PENTOS_EXPLORER_TX_URL ?? '',
      NEXT_TELEMETRY_DISABLED: '1',
    },
    demoDir,
    `demo-${i}`,
  );
  try {
    // discovery always answers; gateway_pubkey is set once the boot check against the chain has passed
    await waitFor(
      `${base}/.well-known/pentos.json`,
      async (r) => r.status === 200 && !!((await r.json().catch(() => ({}))) as { gateway_pubkey?: string }).gateway_pubkey,
    );
    await sleep(1500); // websocket subscription
    const demo = new Demo(base, token);
    await page?.goto(`${base}/live`);
    const shot = async (n: string) => {
      if (page && i === 1) {
        await sleep(700);
        await page.screenshot({ path: `${SHOTS}/run${i}-${n}.png` });
      }
    };

    const human: Human = PLAN.kind === 'given' ? await humanFrom(env, PLAN.human) : await freshHuman(env, deployer!);
    const bind = await ensureBound(env, human);
    const agents = await registerAgents(env, human, 50, { scopes: ['tickets:buy', 'pay'], capUmec: M('0.05'), label: `run${i}` });
    const mate: Human = PLAN.kind === 'given' ? await humanFrom(env, PLAN.teammate) : await freshHuman(env, deployer!, M('1'));
    await ensureBound(env, mate);
    const mateKeys = await registerAgents(env, mate, 1, { scopes: ['tickets:buy'], capUmec: '0', label: 'mate' });
    const swarm = agentsFor({ ...env, PENTOS_RELAYER_URL: `http://127.0.0.1:${RELAYER_PORT}` }, agents.keys);
    const teammate = agentsFor(env, mateKeys.keys)[0];
    if (bind.txHash) void demo.event('bind', 'BindPrincipal', bind.txHash);
    void demo.event('register', 'RegisterAgents x50 (one tx)', agents.txHash);

    const a = await actModeA(demo, 50);
    expect(a.sold === 20, 'Mode A sells all 20', a);
    expect(a.results.ok === 20 && a.results.sold_out === 80, 'Mode A: 20 ok, 80 sold_out', a.results);
    await shot('1-mode-a');

    // Mode B's usage is what the receipt covers, so it must fall in one epoch: start early in one
    const margin = Math.min(120, EPOCH_SECS / 2);
    const into = (Date.now() / 1000) % EPOCH_SECS;
    if (into > EPOCH_SECS - margin) {
      say(`run ${i}: waiting ${Math.ceil(EPOCH_SECS - into)} s for a fresh epoch`);
      await sleep((EPOCH_SECS - into + 1) * 1000);
    }
    const epochB = Math.floor(Date.now() / 1000 / EPOCH_SECS);
    const b = await actModeB(demo, swarm, teammate);
    expect(Math.floor(Date.now() / 1000 / EPOCH_SECS) === epochB, 'Mode B ran within one epoch', { epochB, EPOCH_SECS });
    expect(b.results.ok === 2 && b.results.human_quota_exhausted === 48, 'Mode B: 2 ok, 48 human_quota_exhausted', b.results);
    expect(b.teammate[0] === 'ok' && b.teammate[1] === 'ok' && /quota_exhausted/.test(b.teammate[2] ?? ''), "teammate's own 2, then refused", b.teammate);
    expect(b.sold === 4, 'Mode B sold 4 (2 + teammate 2)', b.sold);
    await shot('2-mode-b');

    const mcp = await mcpRefusal(agents.keys[0]!.private_key, base);
    expect(mcp.valid === true && mcp.status === 429 && mcp.code === 'human_quota_exhausted', 'MCP agent refused at the human limit', mcp);

    const pay = await actPay({ ...env, PENTOS_RELAYER_URL: `http://127.0.0.1:${RELAYER_PORT}` }, demo, human, swarm, {
      amount: M('0.01'),
      capUmec: M('0.1'),
      to: env.MERCHANT_ADDRESS!,
    });
    expect(pay.results.ok === 10 && pay.results.HumanCapExceeded === 40, 'pay: 10 ok, 40 HumanCapExceeded', pay.results);
    expect(pay.spentThisRun === M('0.1'), 'exactly 0.1 MEC spent', pay.spentThisRun);
    await shot('3-pay');

    // A counted report costs a reused human 100 reputation for good, so with reused
    // humans only run 1 files one (the budget is checked before run 1).
    const reportThisRun = PLAN.kind === 'fresh' || i === 1;
    const scrape = reportThisRun
      ? await actScrape(env, demo, human.client, human.address, swarm[49]!)
      : { results: { scope_denied: 3 }, reportTx: undefined, counted: false, scoreBefore: 0, scoreAfter: 0, skipped: true as const };
    expect(scrape.results.scope_denied === 3, '3 x scope_denied', scrape.results);
    if ('skipped' in scrape) {
      say(`run ${i}: scrape/report skipped (reused human; run 1 filed it)`);
    } else if (PLAN.kind === 'fresh') {
      expect(scrape.reportTx && scrape.counted && scrape.scoreBefore === 500 && scrape.scoreAfter === 400, 'report counted: 500 -> 400', scrape);
    } else {
      // reused humans carry earlier runs' reports and revocations: check the drop only (floor 0)
      const drop = scrape.scoreBefore - scrape.scoreAfter;
      expect(scrape.reportTx && scrape.counted && (drop === 100 || (scrape.scoreAfter === 0 && drop >= 0)), 'report counted: -100', scrape);
    }

    const receipt = await actReceipt(env, demo, human, serviceId, epochB, EPOCH_SECS);
    expect(receipt.verified && receipt.units === 2 && receipt.humans === 2 && receipt.totalUnits === 4, 'receipt: 2 humans, 4 units, proof verifies', receipt);

    const kill = await actKill(env, demo, human, swarm);
    expect(kill.refused === 50 && kill.allMs !== null && kill.allMs < 5000, 'RevokeAll refuses all 50 in < 5 s', kill);
    await shot('4-kill');

    const fmt = (t: Record<string, number>) => Object.fromEntries(Object.entries(t).sort());
    return {
      run: i,
      service_id: serviceId,
      human: human.address,
      outcome: {
        modeA: { sold: a.sold, results: fmt(a.results) },
        modeB: { sold: b.sold, results: fmt(b.results), teammate: b.teammate },
        mcp,
        pay: { results: fmt(pay.results), spent_umec: pay.spentThisRun },
        report: {
          counted: scrape.counted,
          reputation: 'skipped' in scrape ? 'skipped: reused human, filed in run 1' : PLAN.kind === 'fresh' ? `${scrape.scoreBefore} -> ${scrape.scoreAfter}` : 'reused human: -100',
        },
        receipt: { humans: receipt.humans, total_units: receipt.totalUnits, my_units: receipt.units, proof_verified: receipt.verified },
        kill: { refused: `${kill.refused}/${kill.agents}`, under_5s: (kill.allMs ?? 1e9) < 5000 },
      },
      timings_ms: { modeA: a.ms, modeB: b.ms, pay: pay.ms, kill_first: kill.firstMs, kill_all: kill.allMs, kill_all_gateway: kill.gatewayAllMs },
      txs: {
        register_service: reg.txHash,
        verify_service: reg.verifyTxHash,
        bind: bind.txHash,
        register_agents: agents.txHash,
        pay: pay.txs[0],
        report: scrape.reportTx,
        receipt: receipt.txHash,
        revoke_all: kill.txHash,
      },
    };
  } catch (e) {
    console.error(`[demo-${i}] last output:\n${(server as ChildProcess & { tail: () => string }).tail()}`);
    throw e;
  } finally {
    server.kill('SIGTERM');
  }
}

/**
 * Reused humans keep their reputation between runs: each run's kill switch (RevokeAll)
 * costs 20 and run 1's counted report 100. Fail now, with the numbers, rather than
 * with low_reputation in the middle of a run.
 */
async function checkReputationBudget(policy: Policy) {
  if (PLAN.kind !== 'given') return;
  const h = await humanFrom(env, PLAN.human);
  const rep = (await h.client.queryContractSmart(env.PENTOS_CONTRACT, { reputation: { owner: h.address } })) as { score: number };
  const need = policy.min_reputation + 100 + 20 * RUNS;
  if (rep.score < need) {
    throw new Error(
      `HUMAN_MNEMONIC's reputation is ${rep.score}; ${RUNS} runs need at least ${need} (policy minimum ${policy.min_reputation} + 100 for the report + 20 per kill switch). Use another human, or E2E_RUNS=${Math.max(0, Math.floor((rep.score - policy.min_reputation - 100) / 20))}.`,
    );
  }
}

async function main() {
  mkdirSync(SHOTS, { recursive: true });
  const reader = await CosmWasmClient.create(await cometClient(env.PENTOS_RPC));
  EPOCH_SECS = ((await reader.queryContractSmart(env.PENTOS_CONTRACT, { config: {} })) as { epoch_secs: number }).epoch_secs;
  reader.disconnect();
  say(`contract epoch: ${EPOCH_SECS} s`);
  const policy = JSON.parse(readFileSync(resolve(demoDir, 'policy.json'), 'utf8')) as Policy;
  // the funder of fresh humans (devnet); reused humans need no funder
  const deployer = PLAN.kind === 'fresh' ? await humanFrom(env, env.DEPLOYER_MNEMONIC!) : null;

  run('pnpm', ['exec', 'tsx', 'src/index.ts'], { PORT: String(RELAYER_PORT), HOST: '127.0.0.1', LOG_LEVEL: 'warn' }, resolve(root, 'services/relayer'), 'relayer');
  if (!process.env.E2E_SKIP_BUILD || !existsSync(resolve(demoDir, '.next/BUILD_ID'))) {
    say('next build');
    await new Promise<void>((ok, fail) => {
      const b = spawn('pnpm', ['exec', 'next', 'build'], { cwd: demoDir, env: { ...process.env, NEXT_TELEMETRY_DISABLED: '1' }, stdio: 'ignore' });
      b.on('exit', (c) => (c === 0 ? ok() : fail(new Error(`next build exited ${c}`))));
    });
  }
  await waitFor(`http://127.0.0.1:${RELAYER_PORT}/healthz`, (r) => r.ok);

  let browser: any;
  let page: any;
  try {
    const { chromium } = createRequire(import.meta.url)('playwright');
    browser = await chromium.launch();
    page = await browser.newPage({ viewport: { width: 1600, height: 900 } });
  } catch {
    say('playwright not available: no /live screenshots');
  }

  if (PLAN.kind === 'given') await checkReputationBudget(policy);

  const records: RunRecord[] = [];
  for (let i = 1; i <= RUNS; i++) {
    const t0 = Date.now();
    const r = await oneRun(i, deployer, policy, page);
    records.push(r);
    say(`run ${i} OK in ${((Date.now() - t0) / 1000).toFixed(1)} s`, JSON.stringify(r.timings_ms));
  }
  await browser?.close();

  // with reused humans only run 1 files the report, so compare the rest of the outcome
  const comparable = (o: RunRecord['outcome']) => JSON.stringify(PLAN.kind === 'fresh' ? o : { ...o, report: undefined });
  const first = comparable(records[0]!.outcome);
  for (const r of records) expect(comparable(r.outcome) === first, `run ${r.run} outcome identical to run 1`, r.outcome);

  const file = resolve(root, runsFileFor(env.PENTOS_CHAIN_ID));
  writeFileSync(
    file,
    JSON.stringify({ chain_id: env.PENTOS_CHAIN_ID, contract: env.PENTOS_CONTRACT, ran_at: new Date().toISOString(), runs: records }, null, 2) + '\n',
  );
  say(`${RUNS} runs, identical outcomes. Records in ${file}`);
  console.log(JSON.stringify(records[0]!.outcome, null, 2));
}

main().then(
  () => {
    for (const p of procs) p.kill('SIGTERM');
    process.exit(0);
  },
  (e) => {
    console.error('[e2e] FAILED:', e);
    for (const p of procs) p.kill('SIGTERM');
    process.exit(1);
  },
);
