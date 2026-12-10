/**
 * The demo acts (spec 15, 24) as functions, shared by the swarm CLI and the e2e run.
 * Every act returns plain numbers so a run can be asserted and recorded.
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { SigningCosmWasmClient } from '@cosmjs/cosmwasm-stargate';
import { DirectSecp256k1HdWallet } from '@cosmjs/proto-signing';
import { GasPrice, calculateFee } from '@cosmjs/stargate';
import { toUtf8 } from '@cosmjs/encoding';
import { MsgExecuteContract } from 'cosmjs-types/cosmwasm/wasm/v1/tx';
import { PentosAgent, PentosError } from '@pentos/agent';
import { verifyProof } from '@pentos/gateway';
import { agentsFileProblem, agentViewProblem } from './run-env';
import { explorerTxUrl } from '../lib/explorer';
import { chainFromEnv, cometClient, minFeeFromEnv, toBaseUnits, withMinFee } from '@pentos/shared';
import {
  bindPayload,
  didHash,
  generateKey,
  leafHashHex,
  signedNewAgent,
  signPayload,
  type AgentView,
  type PrincipalView,
  type ReceiptView,
  type ReputationView,
  type SpendResponse,
} from '@pentos/shared';

export interface Env {
  PENTOS_CHAIN_ID: string;
  PENTOS_RPC: string;
  PENTOS_CONTRACT: string;
  PENTOS_PREFIX: string;
  PENTOS_DENOM: string;
  PENTOS_GAS_PRICE: string;
  PENTOS_RELAYER_URL?: string;
  PENTOS_ATTESTOR_URL?: string;
  ATTESTOR_PRIVATE_KEY?: string;
  PENTOS_EXPLORER_TX_URL?: string;
}

export const log = (...a: unknown[]) => console.log('[swarm]', ...a);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const DAY = 86400;

// ------------------------------------------------------------------ humans

export interface Human {
  address: string;
  mnemonic: string;
  client: SigningCosmWasmClient;
  didHash: string;
}

export async function humanFrom(env: Env, mnemonic: string): Promise<Human> {
  const w = await DirectSecp256k1HdWallet.fromMnemonic(mnemonic, { prefix: env.PENTOS_PREFIX });
  const [acct] = await w.getAccounts();
  const client = withMinFee(await SigningCosmWasmClient.createWithSigner(await cometClient(env.PENTOS_RPC), w, { gasPrice: GasPrice.fromString(env.PENTOS_GAS_PRICE) }), {
    gasPrice: env.PENTOS_GAS_PRICE,
    minFee: minFeeFromEnv(env as unknown as Record<string, string | undefined>),
  });
  const p = (await client.queryContractSmart(env.PENTOS_CONTRACT, { principal: { owner: acct!.address } })) as PrincipalView | null;
  return { address: acct!.address, mnemonic, client, didHash: p?.did_hash ?? '' };
}

/** A brand-new human funded by `funder`: the e2e uses one per run so runs are identical. */
/** A MEC amount in base units for this chain (8 decimals on ME Hub, 6 on the devnet). */
export function mec(env: Record<string, string | undefined>, display: string): string {
  return toBaseUnits(display, chainFromEnv(env).decimals).toString();
}

export async function freshHuman(env: Env, funder: Human, umec = mec(env as unknown as Record<string, string | undefined>, '5')): Promise<Human> {
  const w = await DirectSecp256k1HdWallet.generate(12, { prefix: env.PENTOS_PREFIX });
  const h = await humanFrom(env, w.mnemonic);
  await funder.client.sendTokens(funder.address, h.address, [{ denom: env.PENTOS_DENOM, amount: umec }], 1.5);
  return h;
}

const exec = (env: Env, h: Human, msg: object, funds?: string) =>
  h.client.execute(h.address, env.PENTOS_CONTRACT, msg, 1.5, undefined, funds ? [{ denom: env.PENTOS_DENOM, amount: funds }] : undefined);

/**
 * Bind (or refresh) through the attestor when PENTOS_ATTESTOR_URL is set; on the
 * devnet without one, sign the attestation locally with ATTESTOR_PRIVATE_KEY.
 */
export async function ensureBound(env: Env, h: Human): Promise<{ didHash: string; txHash?: string }> {
  const q = (await h.client.queryContractSmart(env.PENTOS_CONTRACT, { principal: { owner: h.address } })) as PrincipalView | null;
  const now = Math.floor(Date.now() / 1000);
  if (q && q.bound && q.attested_until > now + 3600) {
    h.didHash = q.did_hash;
    return { didHash: q.did_hash };
  }
  let att: { did_hash: string; expiry: number; sig: string };
  if (env.PENTOS_ATTESTOR_URL) {
    const r = await fetch(`${env.PENTOS_ATTESTOR_URL.replace(/\/$/, '')}/v1/attest`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ address: h.address }),
    });
    if (!r.ok) throw new Error(`attestor: HTTP ${r.status} ${await r.text()}`);
    att = (await r.json()) as typeof att;
  } else {
    if (!env.ATTESTOR_PRIVATE_KEY) throw new Error('set PENTOS_ATTESTOR_URL (or ATTESTOR_PRIVATE_KEY on the devnet)');
    if (/^mechain_/.test(env.PENTOS_CHAIN_ID)) throw new Error('local attestations are for the devnet only');
    const did_hash = didHash(`did:me:devnet:${h.address}`);
    const expiry = now + 6 * DAY;
    att = {
      did_hash,
      expiry,
      sig: signPayload(env.ATTESTOR_PRIVATE_KEY, bindPayload({ chainId: env.PENTOS_CHAIN_ID, contract: env.PENTOS_CONTRACT, owner: h.address, didHash: did_hash, expiry })),
    };
  }
  const msg =
    q && q.did_hash === att.did_hash
      ? { refresh_binding: { expiry: att.expiry, attestor_sig: att.sig } }
      : { bind_principal: { did_hash: att.did_hash, expiry: att.expiry, attestor_sig: att.sig } };
  const r = await exec(env, h, msg);
  h.didHash = att.did_hash;
  return { didHash: att.did_hash, txHash: r.transactionHash };
}

// ------------------------------------------------------------------ agents

export interface AgentKey {
  label: string;
  agent_pubkey: string;
  private_key: string;
}

export interface AgentsFile {
  pentos: '1';
  chain_id: string;
  contract: string;
  owner: string;
  created_at: string;
  agents: AgentKey[];
}

export function readAgents(file: string): AgentsFile | null {
  if (!existsSync(file)) return null;
  try {
    return JSON.parse(readFileSync(file, 'utf8')) as AgentsFile;
  } catch {
    return { pentos: 'invalid' } as unknown as AgentsFile;
  }
}

/** Anything that can run a contract query (a signing client or a plain CosmWasmClient). */
export interface Querier {
  queryContractSmart(address: string, msg: Record<string, unknown>): Promise<unknown>;
}

/** Register n fresh agents in one RegisterAgents tx (50 max) and write them to agents.json. */
export async function registerAgents(
  env: Env,
  h: Human,
  n: number,
  o: { scopes: string[]; capUmec: string; days?: number; file?: string; label?: string; force?: boolean },
): Promise<{ keys: AgentKey[]; txHash: string }> {
  if (o.file && existsSync(o.file) && !o.force) throw new Error(`${o.file} exists: not overwriting it (pass --force to replace it)`);
  if (n < 1 || n > 50) throw new Error('1 to 50 agents per transaction');
  const keys = Array.from({ length: n }, (_, i) => {
    const k = generateKey();
    return { label: `${o.label ?? 'swarm'}-${String(i + 1).padStart(2, '0')}`, agent_pubkey: k.pubkeyHex, private_key: k.privateKeyHex };
  });
  const expiry = Math.floor(Date.now() / 1000) + (o.days ?? 7) * DAY;
  const reg = { chainId: await h.client.getChainId(), contract: env.PENTOS_CONTRACT, owner: h.address };
  const r = await exec(env, h, {
    register_agents: {
      agents: keys.map((k) =>
        signedNewAgent(k.private_key, reg, { label: k.label, scopes: o.scopes, daily_spend_cap: o.capUmec, expiry }),
      ),
    },
  });
  if (o.file) {
    const f: AgentsFile = { pentos: '1', chain_id: env.PENTOS_CHAIN_ID, contract: env.PENTOS_CONTRACT, owner: h.address, created_at: new Date().toISOString(), agents: keys };
    writeFileSync(o.file, JSON.stringify(f, null, 2), { mode: 0o600 });
  }
  return { keys, txHash: r.transactionHash };
}

/**
 * Why agents.json cannot be used as is (file, chain and scopes checked), or null when
 * its first n agents are registered, valid and have the scopes.
 */
export async function agentsProblem(env: Env, q: Querier, file: string, n: number, o: { scopes: string[]; owner?: string }): Promise<string | null> {
  const f = readAgents(file);
  const bad = agentsFileProblem(f, { chainId: env.PENTOS_CHAIN_ID, contract: env.PENTOS_CONTRACT, n, owner: o.owner });
  if (bad) return bad;
  const views = await Promise.all(
    f!.agents
      .slice(0, n)
      .map((a) => (q.queryContractSmart(env.PENTOS_CONTRACT, { agent: { agent_pubkey: a.agent_pubkey } }) as Promise<AgentView | null>).catch(() => null)),
  );
  for (let i = 0; i < views.length; i++) {
    const why = agentViewProblem(views[i] ?? null, { scopes: o.scopes, owner: f!.owner });
    if (why) return `agent ${f!.agents[i]!.label} ${why}`;
  }
  return null;
}

/**
 * The swarm's agents from agents.json, checked on-chain. It never registers silently:
 * when the file is missing or unfit it fails with what to do, unless `register` is set
 * (--register / SWARM_REGISTER=1); it never overwrites an existing file without `force`.
 */
export async function ensureAgents(
  env: Env,
  q: Querier,
  h: Human | null,
  n: number,
  file: string,
  o: { scopes: string[]; capUmec: string; register?: boolean; force?: boolean; label?: string },
): Promise<{ keys: AgentKey[]; owner: string; txHash?: string }> {
  const why = await agentsProblem(env, q, file, n, { scopes: o.scopes, owner: o.register ? h?.address : undefined });
  if (!why) {
    const f = readAgents(file)!;
    return { keys: f.agents.slice(0, n), owner: f.owner };
  }
  const exists = existsSync(file);
  if (!o.register) {
    throw new Error(
      `${file}: ${why}.\n` +
        `  Make the agents in the console: Agents -> "TicketDrop demo preset" (${n} agents, scopes ${o.scopes.join(' + ')}), ` +
        `register them, then save the downloaded agents.json as ${file}.\n` +
        `  Or pass --register (SWARM_REGISTER=1) to register ${n} new agents with HUMAN_MNEMONIC${exists ? ' (and --force to replace the existing file)' : ''}.`,
    );
  }
  if (!h) throw new Error(`${file}: ${why}; --register needs HUMAN_MNEMONIC to sign RegisterAgents`);
  if (exists && !o.force) throw new Error(`${file}: ${why}. It exists: pass --force to replace it with ${n} new agents`);
  const r = await registerAgents(env, h, n, { scopes: o.scopes, capUmec: o.capUmec, file, force: o.force, label: o.label });
  return { keys: r.keys, owner: h.address, txHash: r.txHash };
}

export function agentsFor(env: Env, keys: AgentKey[]): PentosAgent[] {
  return keys.map((k) =>
    PentosAgent.fromKey(k.private_key, { rpc: env.PENTOS_RPC, contract: env.PENTOS_CONTRACT, chainId: env.PENTOS_CHAIN_ID, relayerUrl: env.PENTOS_RELAYER_URL }),
  );
}

// ------------------------------------------------------------------ demo server

export class Demo {
  constructor(
    readonly base: string,
    private readonly token: string,
  ) {}

  private async admin(path: string, body: unknown = {}) {
    const r = await fetch(`${this.base}${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${this.token}` },
      body: JSON.stringify(body),
    });
    const j = (await r.json().catch(() => ({}))) as Record<string, unknown>;
    if (!r.ok) throw new Error(`${path}: HTTP ${r.status} ${JSON.stringify(j)}`);
    return j;
  }
  /** apiKeys / agents: the keys this run uses, so only they appear on the /live grid */
  reset(mode: 'A' | 'B', allow: { apiKeys?: string[]; agents?: string[] } = {}) {
    return this.admin('/admin/reset', { mode, ...allow });
  }
  event(kind: string, text: string, tx?: string) {
    return this.admin('/admin/event', { kind, text, tx }).catch(() => undefined);
  }
  /** agoMs: ms since the RevokeAll broadcast, measured here (the server never compares clocks) */
  kill(k: { owner: string; tx?: string; agoMs: number; startedAt?: number }) {
    return this.admin('/admin/event', { kill: k });
  }
  receipt(epoch?: number) {
    return this.admin('/admin/receipt', epoch === undefined ? {} : { epoch }) as Promise<{ epoch: number; posted: boolean; root?: string; txHash?: string; totalUnits?: number; humans?: number }>;
  }
  async live() {
    return (await (await fetch(`${this.base}/api/live`)).json()) as import('../lib/live-types').LiveSnapshot;
  }
}

const codeOf = (e: unknown) => (e instanceof PentosError ? e.code : (e as Error).message);
function tally(xs: string[]): Record<string, number> {
  const t: Record<string, number> = {};
  for (const x of xs) t[x] = (t[x] ?? 0) + 1;
  return t;
}

// ------------------------------------------------------------------ acts

/** Mode A: n API keys, each tries twice at once. All 20 tickets go to whoever runs the most keys. */
export async function actModeA(demo: Demo, n: number) {
  const keys = Array.from({ length: n }, () => randomBytes(8).toString('hex'));
  await demo.reset('A', { apiKeys: keys });
  const t0 = performance.now();
  const results = await Promise.all(
    keys.flatMap((k) =>
      [0, 1].map(async () => {
        const r = await fetch(`${demo.base}/tickets`, { method: 'POST', headers: { 'x-api-key': k, 'content-type': 'application/json' }, body: '{}' });
        return r.status === 201 ? 'ok' : (((await r.json()) as { error?: string }).error ?? `http_${r.status}`);
      }),
    ),
  );
  const ms = Math.round(performance.now() - t0);
  const sold = (await demo.live()).sold;
  return { requests: results.length, sold, results: tally(results), ms };
}

const buy = (base: string, a: PentosAgent) =>
  a.fetch(`${base}/tickets`, { method: 'POST', body: '{}', headers: { 'content-type': 'application/json' } }).then(
    (r) => (r.status === 201 ? 'ok' : `http_${r.status}`),
    codeOf,
  );

/** Mode B: the same human's agents, one try each at once. Pentos sells per_human (2), refuses the rest. */
export async function actModeB(demo: Demo, agents: PentosAgent[], teammate?: PentosAgent) {
  await demo.reset('B', { agents: [...agents, ...(teammate ? [teammate] : [])].map((a) => a.pubkeyHex) });
  const t0 = performance.now();
  const results = await Promise.all(agents.map((a) => buy(demo.base, a)));
  const ms = Math.round(performance.now() - t0);
  const mate = teammate ? [await buy(demo.base, teammate), await buy(demo.base, teammate), await buy(demo.base, teammate)] : [];
  const sold = (await demo.live()).sold;
  return { requests: results.length, sold, results: tally(results), teammate: mate, ms };
}

/** n agents pay `amount` umec at once against a shared cap of `capUmec` for this run. */
export async function actPay(env: Env, demo: Demo, h: Human, agents: PentosAgent[], o: { amount: string; capUmec: string; to: string }) {
  if (!env.PENTOS_RELAYER_URL) throw new Error('--pay needs PENTOS_RELAYER_URL');
  // Same-day reruns: the cap is today's spend plus this run's budget, so exactly cap/amount land each time.
  const spend = (await h.client.queryContractSmart(env.PENTOS_CONTRACT, { spend: { owner: h.address } })) as SpendResponse;
  const cap = (BigInt(spend.human_spent) + BigInt(o.capUmec)).toString();
  const vault = BigInt((await h.client.queryContractSmart(env.PENTOS_CONTRACT, { vault: { owner: h.address } })) as string);
  if (vault < BigInt(o.capUmec)) await exec(env, h, { deposit: {} }, (BigInt(o.capUmec) * 10n - vault).toString());
  await exec(env, h, { set_human_cap: { daily_cap: cap } });
  const t0 = performance.now();
  const results = await Promise.all(
    agents.map((a) =>
      a.pay({ to: o.to, amount: o.amount }).then(
        (r) => ({ code: 'ok', tx: r.txHash }),
        (e) => ({ code: codeOf(e), tx: undefined as string | undefined }),
      ),
    ),
  );
  const ms = Math.round(performance.now() - t0);
  const ok = results.filter((r) => r.code === 'ok');
  for (const r of ok) void demo.event('pay', `pay ${Number(o.amount) / 1e6} MEC`, r.tx);
  const reverts = results.length - ok.length;
  if (reverts) void demo.event('revert', `${reverts} pays reverted: ${Object.keys(tally(results.filter((r) => r.code !== 'ok').map((r) => r.code))).join(', ')}`);
  const after = (await h.client.queryContractSmart(env.PENTOS_CONTRACT, { spend: { owner: h.address } })) as SpendResponse;
  return {
    requests: results.length,
    results: tally(results.map((r) => r.code)),
    txs: ok.map((r) => r.tx!),
    spentThisRun: (BigInt(after.human_spent) - BigInt(spend.human_spent)).toString(),
    cap,
    ms,
  };
}

/** One agent reads a route outside its scopes 3 times; the gateway files a Report on-chain. */
export async function actScrape(env: Env, demo: Demo, q: Querier, owner: string, a: PentosAgent) {
  const rep = async () => (await q.queryContractSmart(env.PENTOS_CONTRACT, { reputation: { owner } })) as ReputationView;
  const before = await rep();
  const results: string[] = [];
  for (let i = 0; i < 3; i++) {
    results.push(await a.fetch(`${demo.base}/attendees`).then((r) => `http_${r.status}`, codeOf));
  }
  let report: { tx?: string; text: string } | undefined;
  for (let i = 0; i < 60 && !report; i++) {
    const live = await demo.live();
    report = live.feed.find((f) => f.kind === 'report' && f.text.includes(a.pubkeyHex.slice(0, 10)));
    if (!report) await sleep(250);
  }
  // reputation is read at query time; give the block a moment
  let after = await rep();
  for (let i = 0; i < 20 && report && after.reports_against === before.reports_against; i++) {
    await sleep(250);
    after = await rep();
  }
  return { results: tally(results), reportTx: report?.tx, counted: report ? !report.text.includes('already counted') : false, scoreBefore: before.score, scoreAfter: after.score };
}

/**
 * Post the receipt for `epoch` once it has ended (the contract refuses running
 * epochs), then check the human's own proof against the on-chain root.
 */
export async function actReceipt(env: Env, demo: Demo, h: Human, serviceId: string, epoch: number, epochSecs: number) {
  const wait = ((epoch + 1) * epochSecs + 3) * 1000 - Date.now(); // + a block for chain time
  if (wait > 0) await sleep(wait);
  const r = await demo.receipt(epoch);
  const onChain = (await h.client.queryContractSmart(env.PENTOS_CONTRACT, { receipt: { service_id: serviceId, epoch: r.epoch } })) as ReceiptView | null;
  const proofRes = await fetch(`${demo.base}/pentos/v1/proof/${r.epoch}/${h.didHash}`);
  const proof = proofRes.ok ? ((await proofRes.json()) as { units: number; leaf: string; proof: string[] }) : null;
  const verified = !!(onChain && proof && proof.leaf === leafHashHex(h.didHash, proof.units) && verifyProof(proof.leaf, proof.proof, onChain.merkle_root));
  return { epoch: r.epoch, txHash: r.txHash, root: onChain?.merkle_root, humans: onChain?.humans, totalUnits: onChain?.total_units, units: proof?.units, verified };
}

/**
 * Kill switch: every agent probes the gateway (HEAD /pentos/v1/quota) every 100 ms;
 * the human broadcasts RevokeAll; we time until every agent is refused.
 * Without the human's key (h = null) the human presses "Stop all agents" in the console
 * instead; the demo server then starts its timer from the chain event, and the times
 * here run from the first refusal (the broadcast time is not known to this machine).
 */
export async function actKill(env: Env, demo: Demo, h: Human | null, agents: PentosAgent[], o: { owner?: string; timeoutMs?: number } = {}) {
  const timeoutMs = o.timeoutMs ?? (h ? 15_000 : 120_000);
  const refusedAt = new Map<string, number>();
  let stop = false;
  let t0 = 0;
  let armed = false;
  const probe = async (a: PentosAgent) => {
    while (!stop && !refusedAt.has(a.pubkeyHex)) {
      try {
        await a.quota(demo.base);
      } catch (e) {
        const c = codeOf(e);
        if (armed && (c === 'revoked' || c === 'epoch')) {
          const now = performance.now();
          if (!t0) t0 = now;
          refusedAt.set(a.pubkeyHex, now);
        }
      }
      await sleep(100);
    }
  };
  const loops = agents.map(probe);
  await sleep(300);
  let txHash: string | undefined;
  if (h) {
    // sign, then time from the broadcast (CheckTx accepted) to each refusal
    const msg = {
      typeUrl: '/cosmwasm.wasm.v1.MsgExecuteContract',
      value: MsgExecuteContract.fromPartial({ sender: h.address, contract: env.PENTOS_CONTRACT, msg: toUtf8(JSON.stringify({ revoke_all: {} })), funds: [] }),
    };
    const gas = await h.client.simulate(h.address, [msg], undefined);
    const fee = calculateFee(Math.ceil(gas * 1.5), GasPrice.fromString(env.PENTOS_GAS_PRICE));
    const wall = Date.now();
    t0 = performance.now();
    armed = true;
    txHash = await h.client.signAndBroadcastSync(h.address, [msg], fee);
    await demo.kill({ owner: h.address, tx: txHash, agoMs: Math.round(performance.now() - t0), startedAt: wall });
  } else {
    armed = true;
    log(`press "Stop all agents" in the console${o.owner ? ` for ${o.owner}` : ''} now (waiting up to ${Math.round(timeoutMs / 1000)} s)`);
  }
  const deadline = performance.now() + timeoutMs;
  while (refusedAt.size < agents.length && performance.now() < deadline) await sleep(50);
  stop = true;
  await Promise.all(loops);
  const times = [...refusedAt.values()].map((t) => t - t0).sort((a, b) => a - b);
  // the inclusion height, for the run record
  let height: number | undefined;
  for (let i = 0; h && txHash && i < 40 && !height; i++) {
    height = (await h.client.getTx(txHash))?.height;
    if (!height) await sleep(250);
  }
  const live = await demo.live();
  return {
    txHash,
    height,
    timedFrom: h ? ('broadcast' as const) : ('first_refusal' as const),
    agents: agents.length,
    refused: refusedAt.size,
    firstMs: times.length ? Math.round(times[0]!) : null,
    allMs: refusedAt.size === agents.length ? Math.round(times[times.length - 1]!) : null,
    gatewayAllMs: live.kill?.allMs ?? null,
  };
}

export function txUrl(env: Env, tx: string) {
  return explorerTxUrl(env.PENTOS_EXPLORER_TX_URL, tx) ?? tx;
}
