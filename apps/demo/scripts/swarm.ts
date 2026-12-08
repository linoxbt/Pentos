/**
 * Swarm runner (spec 15).
 *
 *   pnpm swarm --agents 50 --mode A      # 50 API keys, all 20 tickets gone
 *   pnpm swarm --agents 50 --mode B      # the same human's 50 agents: 2 sold, 48 x 429 human_quota_exhausted
 *   pnpm swarm --agents 50 --pay 10000   # 50 concurrent pays vs a 0.1 MEC cap: 10 land, 40 revert
 *   pnpm swarm --scrape                  # one agent reads outside its scope x3 -> Report
 *   pnpm swarm --kill                    # RevokeAll while every agent probes: time to refuse all
 *
 * Env (from PENTOS_ENV_FILE, default ../../.env.devnet then ../../.env): PENTOS_*, HUMAN_MNEMONIC
 * (your ME Pass mnemonic on the testnet), HUMAN2_MNEMONIC (teammate), MERCHANT_ADDRESS,
 * DEMO_URL (default http://127.0.0.1:3000), DEMO_ADMIN_TOKEN.
 * Agents are kept in agents.json and reused while valid. Same-day reruns work: the admin
 * reset clears tickets and quota keys, and the pay cap is today's spend + 0.1 MEC.
 */
import { config as loadEnv } from 'dotenv';
import { existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  Demo,
  actKill,
  actModeA,
  actModeB,
  actPay,
  actScrape,
  agentsFor,
  ensureAgents,
  ensureBound,
  humanFrom,
  log,
  txUrl,
  type Env,
} from './swarm-lib';

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, '../../..');
for (const f of [process.env.PENTOS_ENV_FILE, '.env.devnet', '.env']) {
  if (f && existsSync(resolve(root, f))) {
    loadEnv({ path: resolve(root, f), quiet: true });
    break;
  }
}

const argv = process.argv.slice(2);
const flag = (n: string) => argv.includes(n);
const opt = (n: string, d?: string) => {
  const i = argv.indexOf(n);
  return i >= 0 && argv[i + 1] && !argv[i + 1]!.startsWith('--') ? argv[i + 1]! : d;
};

async function main() {
  const env = process.env as unknown as Env & Record<string, string | undefined>;
  for (const k of ['PENTOS_RPC', 'PENTOS_CONTRACT', 'PENTOS_CHAIN_ID'] as const) if (!env[k]) throw new Error(`${k} is not set`);
  env.PENTOS_PREFIX ||= 'me';
  env.PENTOS_DENOM ||= 'umec';
  env.PENTOS_GAS_PRICE ||= '0.02umec';
  const n = Number(opt('--agents', '50'));
  const demo = new Demo(opt('--url', env.DEMO_URL ?? 'http://127.0.0.1:3000')!, env.DEMO_ADMIN_TOKEN ?? '');
  if (!env.DEMO_ADMIN_TOKEN) throw new Error('DEMO_ADMIN_TOKEN is not set');
  const mode = opt('--mode')?.toUpperCase();
  const pay = opt('--pay');
  const out: Record<string, unknown> = {};

  if (mode === 'A') {
    const r = await actModeA(demo, n);
    log(`Mode A: ${n} keys, ${r.requests} requests in ${r.ms} ms -> ${r.sold} sold`, r.results);
    out.modeA = r;
  }

  if (mode === 'B' || pay || flag('--scrape') || flag('--kill')) {
    if (!env.HUMAN_MNEMONIC) throw new Error('HUMAN_MNEMONIC is not set');
    const h = await humanFrom(env, env.HUMAN_MNEMONIC);
    const bound = await ensureBound(env, h);
    if (bound.txHash) void demo.event('bind', `BindPrincipal ${h.address.slice(0, 12)}…`, bound.txHash);
    const file = resolve(here, '..', opt('--agents-file', 'agents.json')!);
    const reg = await ensureAgents(env, h, n, file, { scopes: ['tickets:buy', 'pay'], capUmec: '50000' });
    if (reg.txHash) {
      log(`registered ${n} agents in one tx: ${txUrl(env, reg.txHash)}`);
      void demo.event('register', `RegisterAgents x${n}`, reg.txHash);
    }
    const agents = agentsFor(env, reg.keys);
    log(`human ${h.address}, ${agents.length} agents (${file})`);

    if (mode === 'B') {
      let teammate;
      if (env.HUMAN2_MNEMONIC && !flag('--no-teammate')) {
        const h2 = await humanFrom(env, env.HUMAN2_MNEMONIC);
        await ensureBound(env, h2);
        const k2 = await ensureAgents(env, h2, 1, resolve(here, '..', 'agents.teammate.json'), { scopes: ['tickets:buy'], capUmec: '0' });
        teammate = agentsFor(env, k2.keys)[0];
      }
      const r = await actModeB(demo, agents, teammate);
      log(`Mode B: ${agents.length} agents of one human in ${r.ms} ms -> ${r.sold} sold`, r.results, teammate ? `teammate: ${r.teammate.join(', ')}` : '');
      out.modeB = r;
    }
    if (pay) {
      const to = env.MERCHANT_ADDRESS ?? h.address;
      const r = await actPay(env, demo, h, agents, { amount: pay, capUmec: opt('--cap', '100000')!, to });
      log(`Pay: ${agents.length} x ${pay} umec vs cap ${opt('--cap', '100000')} in ${r.ms} ms`, r.results, `spent ${r.spentThisRun}`);
      for (const tx of r.txs.slice(0, 3)) log('  pay', txUrl(env, tx));
      out.pay = r;
    }
    if (flag('--scrape')) {
      const r = await actScrape(env, demo, h, agents[agents.length - 1]!);
      log(`Scrape: ${JSON.stringify(r.results)}; report ${r.reportTx ? txUrl(env, r.reportTx) : 'not seen'}; reputation ${r.scoreBefore} -> ${r.scoreAfter}`);
      out.scrape = r;
    }
    if (flag('--kill')) {
      const r = await actKill(env, demo, h, agents);
      log(`Kill switch: RevokeAll ${txUrl(env, r.txHash)}; ${r.refused}/${r.agents} refused, first ${r.firstMs} ms, all ${r.allMs} ms`);
      out.kill = r;
    }
    h.client.disconnect();
  }
  if (!Object.keys(out).length) {
    console.log('nothing to do: pass --mode A|B, --pay <umec>, --scrape or --kill (see the header of scripts/swarm.ts)');
  }
  if (flag('--json')) console.log(JSON.stringify(out, null, 2));
}

main().then(
  () => process.exit(0),
  (e) => {
    console.error('[swarm] failed:', e instanceof Error ? e.message : e);
    process.exit(1);
  },
);
