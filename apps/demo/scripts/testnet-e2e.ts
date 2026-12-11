/**
 * End-to-end check of the LIVE deployment on the ME Hub testnet, as a person would use it:
 *
 *   live web app (Vercel) -> Keplr-style wallet -> Bind (real attestor, real ME ID module)
 *   -> 3 agents (keys saved before the register tx) -> daily limit + deposit
 *   -> the agents call the live TicketDrop gateway (Railway) with the SDK: per-human quota
 *   -> one agent pays through the hosted relayer -> kill switch: time until every agent is refused.
 *
 * Only the browser extension is simulated: window.keplr signs with TEST_HUMAN_MNEMONIC, in
 * this process. Everything else is the real site, chain, attestor, relayer and gateway.
 * The wallet must hold a testnet ME ID (ME faucet, "Testnet ME ID" tab) and ~0.5 test MEC.
 *
 *   TEST_HUMAN_MNEMONIC="..." PENTOS_ENV_FILE=.env.testnet pnpm --filter @pentos/demo e2e:testnet
 *
 * Env: TEST_HUMAN_MNEMONIC (required), PENTOS_* from PENTOS_ENV_FILE, SITE_URL (default: the
 * Vercel site), GATEWAY_URL (default: TicketDrop's registered URL), PENTOS_RELAYER_URL.
 */
import { createRequire } from 'node:module';
import { mkdirSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { config as loadEnv } from 'dotenv';
import { DirectSecp256k1HdWallet } from '@cosmjs/proto-signing';
import { CosmWasmClient } from '@cosmjs/cosmwasm-stargate';
import { cometClient, type AgentView } from '@pentos/shared';
import { PentosAgent, PentosError } from '@pentos/agent';
import { envFileName } from './run-env';

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, '../../..');
loadEnv({ path: resolve(root, envFileName()), quiet: true });
const env = process.env as Record<string, string>;
const deployments = JSON.parse(readFileSync(resolve(root, 'deployments/testnet.json'), 'utf8')) as { ticketdrop: { url: string } };
const SITE = (env.SITE_URL ?? 'https://pentos-linoxbt1.vercel.app').replace(/\/$/, '');
const GATEWAY = (env.GATEWAY_URL ?? deployments.ticketdrop.url).replace(/\/$/, '');
const RELAYER = env.PENTOS_RELAYER_URL ?? 'https://relayer-production-77076a56.up.railway.app';
const SHOTS = env.SMOKE_SHOTS ?? resolve(root, 'apps/demo/.smoke-testnet');
mkdirSync(SHOTS, { recursive: true });
const log = (...a: unknown[]) => console.log('[testnet-e2e]', ...a);
const T = { timeout: 90_000 };
const results: Record<string, unknown> = {};

async function main() {
  if (!env.TEST_HUMAN_MNEMONIC) throw new Error('TEST_HUMAN_MNEMONIC is not set');
  if (!env.PENTOS_CHAIN_ID?.startsWith('mechain')) throw new Error('run with PENTOS_ENV_FILE=.env.testnet');
  const wallet = await DirectSecp256k1HdWallet.fromMnemonic(env.TEST_HUMAN_MNEMONIC, { prefix: env.PENTOS_PREFIX ?? 'me' });
  const [acct] = await wallet.getAccounts();
  const address = acct!.address;
  log('human', address, 'site', SITE, 'gateway', GATEWAY);

  const { chromium } = createRequire(import.meta.url)('playwright') as { chromium: { launch(): Promise<any> } };
  const browser = await chromium.launch();
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, acceptDownloads: true });
  const b64 = (u: Uint8Array) => Buffer.from(u).toString('base64');
  const unb64 = (s: string) => new Uint8Array(Buffer.from(s, 'base64'));
  let signatures = 0;
  // the simulated extension hands every SignDoc to this process, which signs it like Keplr would
  await ctx.exposeFunction('__pentosE2eSign', async (body: string, auth: string, chainId: string, accountNumber: string) => {
    signatures++;
    const r = await wallet.signDirect(address, { bodyBytes: unb64(body), authInfoBytes: unb64(auth), chainId, accountNumber: BigInt(accountNumber) });
    return { body: b64(r.signed.bodyBytes), auth: b64(r.signed.authInfoBytes), chainId: r.signed.chainId, accountNumber: r.signed.accountNumber.toString(), signature: r.signature };
  });
  // plain JS in a string: tsx's compiled functions reference helpers the page does not have
  await ctx.addInitScript(`(() => {
    const addr = ${JSON.stringify(address)};
    const enc = (u) => btoa(String.fromCharCode(...u));
    const dec = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
    const pub = dec(${JSON.stringify(b64(acct!.pubkey))});
    window.keplr = {
      enable: async () => {},
      experimentalSuggestChain: async () => {},
      getKey: async () => ({ bech32Address: addr, name: 'e2e' }),
      defaultOptions: {},
      getOfflineSigner: () => ({
        getAccounts: async () => [{ address: addr, algo: 'secp256k1', pubkey: pub }],
        signDirect: async (_signer, doc) => {
          const r = await window.__pentosE2eSign(enc(doc.bodyBytes), enc(doc.authInfoBytes), doc.chainId, String(doc.accountNumber));
          return { signed: { bodyBytes: dec(r.body), authInfoBytes: dec(r.auth), chainId: r.chainId, accountNumber: BigInt(r.accountNumber) }, signature: r.signature };
        },
      }),
    };
  })();`);
  const page = await ctx.newPage();
  const errors: string[] = [];
  page.on('pageerror', (e: Error) => errors.push(e.message));
  const shot = (n: string) => page.screenshot({ path: `${SHOTS}/${n}.png`, fullPage: true });
  const nav = (name: string) => page.getByRole('navigation', { name: 'Console', exact: true }).getByRole('link', { name, exact: true }).click();

  // 1. connect and bind
  await page.goto(`${SITE}/console`);
  await page.getByRole('button', { name: 'Connect Keplr' }).first().click();
  await page.getByTestId('checked-address').filter({ hasText: address }).waitFor(T);
  const status = page.getByTestId('me-id-status');
  await status.filter({ hasText: /ME ID found|Verified human|No ME ID/ }).waitFor(T);
  const s0 = (await status.innerText()).trim();
  if (/No ME ID/.test(s0)) throw new Error(`${address} has no testnet ME ID yet: claim one on the ME faucet ("Testnet ME ID" tab)`);
  await shot('1-bind-before');
  if (!/Verified human/.test(s0)) {
    const t0 = Date.now();
    await page.getByRole('button', { name: 'Bind ME ID' }).click();
    await page.getByTestId('tx-ok').waitFor(T);
    await status.filter({ hasText: 'Verified human' }).waitFor(T);
    results.bind_ms = Date.now() - t0;
  }
  await shot('2-bound');
  log('bound', results.bind_ms ? `in ${results.bind_ms} ms` : '(already)');

  // 2. three agents, keys saved before the register tx
  await nav('Agents');
  const fresh = page.getByRole('button', { name: 'New agents' });
  // the list loads from the chain first: wait for either the open form or the button that opens it
  await page.locator('input[name=label]').or(fresh).first().waitFor(T);
  if (await fresh.isVisible()) await fresh.click();
  await page.locator('input[name=label]').fill('e2e');
  await page.locator('input[name=count]').fill('3');
  const pay = page.getByRole('button', { name: 'pay', exact: true }).first();
  if ((await pay.getAttribute('aria-pressed')) !== 'true') await pay.click();
  await page.locator('input[name=cap]').fill('0.05');
  await page.getByRole('button', { name: 'Create 3 agents' }).click();
  await page.getByTestId('keys-once').waitFor(T);
  const [download] = await Promise.all([page.waitForEvent('download'), page.getByRole('link', { name: /Download agents\.json/ }).click()]);
  const file = JSON.parse(readFileSync((await download.path())!, 'utf8')) as { agents: Array<{ label: string; agent_pubkey: string; private_key: string }> };
  await page.getByLabel('I saved the keys').check();
  const tReg = Date.now();
  await page.getByRole('button', { name: 'Register 3 agents' }).click();
  await page.getByTestId('keys-once').getByTestId('tx-ok').waitFor(T);
  results.register_ms = Date.now() - tReg;
  await page.getByRole('button', { name: 'Done' }).click();
  for (const a of file.agents) await page.locator('[data-testid=agent-row][data-status=active]', { hasText: a.label }).first().waitFor(T);
  await shot('3-agents');
  log('3 agents registered in', results.register_ms, 'ms');

  // 3. daily limit and deposit
  await nav('Allowance');
  await page.getByRole('tab', { name: 'Set cap' }).click();
  await page.locator('input[name=amount]').fill('0.1');
  await page.locator('form button[type=submit]').click();
  await page.getByTestId('human-cap').filter({ hasText: '0.1 MEC' }).waitFor(T);
  await page.getByRole('tab', { name: 'Deposit' }).click();
  await page.locator('input[name=amount]').fill('0.2');
  await page.locator('form button[type=submit]').click();
  await page.getByTestId('tx-ok').last().waitFor(T);
  await shot('4-allowance');
  log('daily limit 0.1 MEC, deposited 0.2 MEC');

  // 4. the agents use TicketDrop: per-human quota is 2 a day, however many agents
  const opts = { rpc: env.PENTOS_RPC, contract: env.PENTOS_CONTRACT, chainId: env.PENTOS_CHAIN_ID, relayerUrl: RELAYER };
  const agents = file.agents.map((a) => PentosAgent.fromKey(a.private_key, opts));
  const buys: string[] = [];
  for (const a of agents) {
    // the SDK throws PentosError for Pentos refusals (quota, scope, revoked) and returns other responses
    try {
      const r = await a.fetch(`${GATEWAY}/tickets`, { method: 'POST', body: '{}', headers: { 'content-type': 'application/json' } });
      const body = (await r.json().catch(() => ({}))) as { error?: string };
      buys.push(r.ok ? `${r.status}` : `${r.status} ${body.error ?? ''}`.trim());
    } catch (e) {
      if (!(e instanceof PentosError)) throw e;
      buys.push(`${e.status} ${e.code}`);
    }
  }
  results.ticket_buys = buys;
  log('ticket buys', buys);
  // one human gets at most 2 a day however many agents ask (fewer if this human already bought today)
  const sold = buys.filter((b) => b.startsWith('2')).length;
  if (sold > 2 || buys.some((b) => !b.startsWith('2') && b !== '429 human_quota_exhausted')) throw new Error(`per-human quota not enforced as expected: ${buys.join(', ')}`);
  if (!buys.includes('429 human_quota_exhausted')) throw new Error('the third agent was not refused');

  // 5. one agent pays 0.01 MEC through the hosted relayer
  const amount = (10n ** BigInt(Number(env.PENTOS_MEC_DECIMALS ?? 8) - 2)).toString();
  // pay TicketDrop's operator, read from its on-chain registration
  const qs = await CosmWasmClient.create(await cometClient(env.PENTOS_RPC!));
  const svc = (await qs.queryContractSmart(env.PENTOS_CONTRACT!, { service: { service_id: 'ticketdrop' } })) as { operator: string } | null;
  qs.disconnect();
  if (!svc) throw new Error('ticketdrop is not registered on-chain');
  const to = svc.operator;
  const tPay = Date.now();
  const paid = await agents[0]!.pay({ to, amount });
  results.pay = { ms: Date.now() - tPay, tx: paid.txHash, to };
  log('paid 0.01 MEC via relayer', results.pay);

  await nav('Usage');
  await page.waitForTimeout(3000);
  await shot('5-usage');

  // 6. kill switch: time from the confirmed transaction until the gateway refuses every agent
  await nav('Kill');
  await page.getByTestId('kill-button').click();
  await page.getByTestId('kill-confirm').click();
  await page.getByTestId('tx-ok').waitFor(T);
  const tKill = Date.now();
  const refusedAt = await Promise.all(
    agents.map(async (a) => {
      for (;;) {
        let why = '';
        try {
          const r = await a.fetch(`${GATEWAY}/tickets`, { method: 'POST', body: '{}', headers: { 'content-type': 'application/json' } });
          why = `${r.status}`;
        } catch (e) {
          if (e instanceof PentosError && (e.status === 401 || e.status === 403)) return { ms: Date.now() - tKill, why: `${e.status} ${e.code}` };
          why = e instanceof PentosError ? `${e.status} ${e.code}` : (e as Error).message;
        }
        if (Date.now() - tKill > 60_000) return { ms: -1, why: `still ${why}` };
        await new Promise((ok) => setTimeout(ok, 150));
      }
    }),
  );
  results.kill_refused = refusedAt;
  await page.getByTestId('kill-active').filter({ hasText: /^0$/ }).waitFor(T);
  await shot('6-killed');
  log('after the kill tx confirmed, agents refused after', refusedAt);
  if (refusedAt.some((r) => r.ms < 0)) throw new Error('an agent was still accepted 60 s after the kill switch');

  // 7. the chain agrees
  const q = await CosmWasmClient.create(await cometClient(env.PENTOS_RPC!));
  const onChain = (await q.queryContractSmart(env.PENTOS_CONTRACT!, { agents_of: { owner: address, limit: 50 } })) as AgentView[];
  q.disconnect();
  const mine = onChain.filter((a) => file.agents.some((f) => f.agent_pubkey === a.agent_pubkey));
  if (mine.length !== 3 || mine.some((a) => a.valid)) throw new Error(`agents still valid on-chain: ${JSON.stringify(mine)}`);
  results.wallet_signatures = signatures;
  if (errors.length) throw new Error(`page errors: ${errors.join('; ')}`);
  await browser.close();
}

main()
  .then(() => {
    log('OK', JSON.stringify(results));
    log(`screenshots in ${SHOTS}`);
    process.exit(0);
  })
  .catch((e) => {
    console.error('[testnet-e2e] FAILED', e, JSON.stringify(results));
    process.exit(1);
  });
