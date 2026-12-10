/**
 * Swarm runner (spec 15).
 *
 *   pnpm swarm --agents 50 --mode A      # 50 API keys, all 20 tickets gone
 *   pnpm swarm --agents 50 --mode B      # the same human's 50 agents: 2 sold, 48 x 429 human_quota_exhausted
 *   pnpm swarm --agents 50 --pay 10000   # base units: 0.01 MEC on the devnet (6 decimals); 1000000 on ME Hub (8)
 *                                        # 50 concurrent pays vs a 0.1 MEC cap (--cap): 10 land, 40 revert
 *   pnpm swarm --scrape                  # one agent reads outside its scope x3 -> Report
 *   pnpm swarm --kill                    # every agent probes; RevokeAll: time until all are refused
 *
 * Agents come from agents.json (--agents-file). Make them in the console: Agents ->
 * "TicketDrop demo preset" (50 agents, scopes tickets:buy + pay), register, and save the
 * downloaded agents.json next to this package. The swarm checks the file on-chain and
 * stops with what to do when it does not fit; it registers new agents only with
 * --register (or SWARM_REGISTER=1), and replaces an existing file only with --force.
 *
 * Env (from PENTOS_ENV_FILE under the repo root, default .env.devnet, then .env): PENTOS_*,
 * DEMO_URL (default http://127.0.0.1:3000), DEMO_ADMIN_TOKEN, MERCHANT_ADDRESS,
 * HUMAN2_MNEMONIC (teammate, optional).
 *
 * HUMAN_MNEMONIC is the human's main wallet mnemonic, kept in a PLAINTEXT env file: anyone
 * who reads that file controls the wallet (its ME ID binding, vault and agents). It is only
 * needed to sign: --register, --pay (deposit + cap) and --kill (RevokeAll from here). Without
 * it, Mode A/B and --scrape run from agents.json alone, and --kill waits for you to press
 * "Stop all agents" in the console. Prefer that: keep the mnemonic in your wallet, not on disk.
 * Same-day reruns work: the admin reset clears tickets and quota keys, and the pay cap is
 * today's spend + 0.1 MEC.
 */
import { cometClient } from '@pentos/shared';
import { config as loadEnv } from 'dotenv';
import { existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CosmWasmClient } from '@cosmjs/cosmwasm-stargate';
import { envFileName } from './run-env';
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
  mec,
  txUrl,
  type Env,
  type Human,
} from './swarm-lib';

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, '../../..');
for (const f of [envFileName(), '.env']) {
  if (existsSync(resolve(root, f))) {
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
  // --pay is base units; --pay-mec takes MEC and converts with this chain's decimals
  const pay = opt('--pay') ?? (opt('--pay-mec') ? mec(env, opt('--pay-mec')!) : undefined);
  const register = flag('--register') || env.SWARM_REGISTER === '1';
  const force = flag('--force');
  const out: Record<string, unknown> = {};

  if (mode === 'A') {
    const r = await actModeA(demo, n);
    log(`Mode A: ${n} keys, ${r.requests} requests in ${r.ms} ms -> ${r.sold} sold`, r.results);
    out.modeA = r;
  }

  if (mode === 'B' || pay || flag('--scrape') || flag('--kill')) {
    if ((register || pay) && !env.HUMAN_MNEMONIC) throw new Error(`HUMAN_MNEMONIC is not set (needed to sign for ${register ? '--register' : '--pay'})`);
    const q = await CosmWasmClient.create(await cometClient(env.PENTOS_RPC));
    let h: Human | null = null;
    if (env.HUMAN_MNEMONIC) {
      h = await humanFrom(env, env.HUMAN_MNEMONIC);
      const bound = await ensureBound(env, h);
      if (bound.txHash) void demo.event('bind', `BindPrincipal ${h.address.slice(0, 12)}…`, bound.txHash);
    }
    const file = resolve(here, '..', opt('--agents-file', 'agents.json')!);
    const reg = await ensureAgents(env, q, h, n, file, { scopes: ['tickets:buy', 'pay'], capUmec: '50000', register, force });
    if (reg.txHash) {
      log(`registered ${n} agents in one tx: ${txUrl(env, reg.txHash)}`);
      void demo.event('register', `RegisterAgents x${n}`, reg.txHash);
    }
    if (h && h.address !== reg.owner) {
      log(`note: ${file} belongs to ${reg.owner}, not to HUMAN_MNEMONIC's ${h.address}`);
      if (pay) throw new Error('--pay sets the cap of the agents\' owner: HUMAN_MNEMONIC must own agents.json');
    }
    const agents = agentsFor(env, reg.keys);
    log(`human ${reg.owner}, ${agents.length} agents (${file})`);

    if (mode === 'B') {
      let teammate;
      if (!flag('--no-teammate')) {
        const f2 = resolve(here, '..', 'agents.teammate.json');
        let h2: Human | null = null;
        if (env.HUMAN2_MNEMONIC) {
          h2 = await humanFrom(env, env.HUMAN2_MNEMONIC);
          await ensureBound(env, h2);
        }
        try {
          const k2 = await ensureAgents(env, q, h2, 1, f2, { scopes: ['tickets:buy'], capUmec: '0', register: register && !!h2, force, label: 'teammate' });
          teammate = agentsFor(env, k2.keys)[0];
        } catch (e) {
          log(`no teammate agent: ${(e as Error).message.split('\n')[0]} (pass --register with HUMAN2_MNEMONIC to make one, or --no-teammate)`);
        }
        h2?.client.disconnect();
      }
      const r = await actModeB(demo, agents, teammate);
      log(`Mode B: ${agents.length} agents of one human in ${r.ms} ms -> ${r.sold} sold`, r.results, teammate ? `teammate: ${r.teammate.join(', ')}` : '');
      out.modeB = r;
    }
    if (pay) {
      const to = env.MERCHANT_ADDRESS ?? h!.address;
      const r = await actPay(env, demo, h!, agents, { amount: pay, capUmec: opt('--cap', mec(env, '0.1'))!, to });
      log(`Pay: ${agents.length} x ${pay} umec vs cap ${opt('--cap', mec(env, '0.1'))} in ${r.ms} ms`, r.results, `spent ${r.spentThisRun}`);
      for (const tx of r.txs.slice(0, 3)) log('  pay', txUrl(env, tx));
      out.pay = r;
    }
    if (flag('--scrape')) {
      const r = await actScrape(env, demo, q, reg.owner, agents[agents.length - 1]!);
      log(`Scrape: ${JSON.stringify(r.results)}; report ${r.reportTx ? txUrl(env, r.reportTx) : 'not seen'}; reputation ${r.scoreBefore} -> ${r.scoreAfter}`);
      out.scrape = r;
    }
    if (flag('--kill')) {
      // RevokeAll is signed here only when HUMAN_MNEMONIC owns the agents; otherwise press it in the console
      const signer = h && h.address === reg.owner ? h : null;
      const r = await actKill(env, demo, signer, agents, { owner: reg.owner });
      log(
        `Kill switch: ${r.txHash ? `RevokeAll ${txUrl(env, r.txHash)}` : 'revoked from the console'}; ${r.refused}/${r.agents} refused, ` +
          `first ${r.firstMs} ms, all ${r.allMs} ms (from ${r.timedFrom === 'broadcast' ? 'the broadcast' : 'the first refusal'})`,
      );
      out.kill = r;
    }
    h?.client.disconnect();
    q.disconnect();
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
