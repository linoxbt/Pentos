/**
 * Console smoke test against the local devnet (scripts/devnet.sh up):
 * fresh human -> Bind -> 3 agents (keys shown and downloaded before the register tx) -> cap + deposit ->
 * Usage (live gateway counter + reputation) -> kill switch, in Chromium at 360 px.
 *
 *   pnpm --filter @pentos/demo e2e:console
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { createRequire } from 'node:module';
import { readFileSync, mkdirSync } from 'node:fs';
import { createServer } from 'node:http';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { config as loadEnv } from 'dotenv';
import { DirectSecp256k1HdWallet } from '@cosmjs/proto-signing';
import { GasPrice, SigningStargateClient } from '@cosmjs/stargate';
import { CosmWasmClient } from '@cosmjs/cosmwasm-stargate';
import { pubkeyFromPrivate, type AgentView, withMinFee, minFeeFromEnv, cometClient } from '@pentos/shared';
import { guardFetchRequest, MemoryStore, pentosGuard } from '@pentos/gateway';
import { envFileName } from './run-env';

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, '../../..');
loadEnv({ path: resolve(root, envFileName()), quiet: true });
const env = process.env as Record<string, string>;
const SHOTS = process.env.SMOKE_SHOTS ?? resolve(root, 'apps/demo/.smoke');
mkdirSync(SHOTS, { recursive: true });
const PORTS = { console: 3101, attestor: 8797, gateway: 8798 };
const procs: ChildProcess[] = [];
const log = (...a: unknown[]) => console.log('[smoke]', ...a);

async function waitHttp(url: string, ms = 120_000) {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    try {
      const r = await fetch(url);
      if (r.status < 500) return;
    } catch {}
    await new Promise((r) => setTimeout(r, 300));
  }
  throw new Error(`timeout waiting for ${url}`);
}

function run(cmd: string, args: string[], extra: Record<string, string>, cwd: string, name: string): ChildProcess {
  const p = spawn(cmd, args, { cwd, env: { ...process.env, ...extra }, stdio: ['ignore', 'pipe', 'pipe'] });
  let tail = '';
  const keep = (d: Buffer) => (tail = (tail + d.toString()).slice(-4000));
  p.stdout!.on('data', keep);
  p.stderr!.on('data', keep);
  p.on('exit', (code) => {
    if (code && code !== 143 && code !== 0) console.error(`[${name}] exited ${code}\n${tail}`);
  });
  procs.push(p);
  return p;
}

async function main() {
  // 1. fresh human, funded by the deployer
  const human = await DirectSecp256k1HdWallet.generate(12, { prefix: env.PENTOS_PREFIX });
  const address = (await human.getAccounts())[0]!.address;
  const deployer = await DirectSecp256k1HdWallet.fromMnemonic(env.DEPLOYER_MNEMONIC!, { prefix: env.PENTOS_PREFIX });
  const depAddr = (await deployer.getAccounts())[0]!.address;
  const bank = withMinFee(await SigningStargateClient.createWithSigner(await cometClient(env.PENTOS_RPC!), deployer, { gasPrice: GasPrice.fromString(env.PENTOS_GAS_PRICE!) }), {
    gasPrice: env.PENTOS_GAS_PRICE!,
    minFee: minFeeFromEnv(env),
  });
  await bank.sendTokens(depAddr, address, [{ denom: env.PENTOS_DENOM!, amount: '5000000' }], 'auto');
  bank.disconnect();
  log('human', address);

  // 2. attestor (DID stub) and a gateway exposing the public usage endpoint
  run('pnpm', ['exec', 'tsx', 'src/index.ts'], { PORT: String(PORTS.attestor), HOST: '127.0.0.1', ATTESTOR_CORS_ORIGINS: '*', LOG_LEVEL: 'warn' }, resolve(root, 'services/attestor'), 'attestor');
  const guard = pentosGuard({
    policy: {
      pentos: '1',
      service_id: 'console-smoke',
      routes: { 'POST /tickets': { scope: 'tickets:buy', cost: 1 } },
      per_human: { window: '1d', units: 2 },
      per_agent: { window: '1d', units: 2 },
      min_reputation: 0,
      require_bound: true,
    },
    redis: new MemoryStore(),
    chain: { chainId: env.PENTOS_CHAIN_ID!, rpc: env.PENTOS_RPC! },
    contract: env.PENTOS_CONTRACT!,
    watch: false,
    unsafeSkipBootCheck: true,
  });
  const gw = createServer(async (req, res) => {
    const r = await guardFetchRequest(guard, new Request(`http://127.0.0.1:${PORTS.gateway}${req.url}`, { method: req.method }));
    const out = 'response' in r ? r.response : new Response('ok');
    res.writeHead(out.status, Object.fromEntries(out.headers));
    res.end(Buffer.from(await out.arrayBuffer()));
  });
  await new Promise<void>((r) => gw.listen(PORTS.gateway, '127.0.0.1', r));

  // 3. build and start the console against the devnet
  const pub = {
    NEXT_PUBLIC_PENTOS_CHAIN_ID: env.PENTOS_CHAIN_ID!,
    NEXT_PUBLIC_PENTOS_RPC: env.PENTOS_RPC!,
    NEXT_PUBLIC_PENTOS_REST: env.PENTOS_REST ?? '',
    NEXT_PUBLIC_PENTOS_PREFIX: env.PENTOS_PREFIX!,
    NEXT_PUBLIC_PENTOS_DENOM: env.PENTOS_DENOM!,
    NEXT_PUBLIC_PENTOS_MEC_DECIMALS: env.PENTOS_MEC_DECIMALS ?? '',
    NEXT_PUBLIC_PENTOS_GAS_PRICE: env.PENTOS_GAS_PRICE!,
    NEXT_PUBLIC_PENTOS_CONTRACT: env.PENTOS_CONTRACT!,
    NEXT_PUBLIC_PENTOS_ATTESTOR_URL: `http://127.0.0.1:${PORTS.attestor}`,
    NEXT_PUBLIC_PENTOS_SERVICES: `http://127.0.0.1:${PORTS.gateway}`,
    NEXT_PUBLIC_PENTOS_DEV_SIGNER: '1',
    NEXT_TELEMETRY_DISABLED: '1',
  };
  const consoleDir = resolve(root, 'apps/demo');
  if (!process.env.SMOKE_SKIP_BUILD) {
    log('next build');
    await new Promise<void>((ok, fail) => {
      const b = spawn('pnpm', ['exec', 'next', 'build'], { cwd: consoleDir, env: { ...process.env, ...pub }, stdio: 'inherit' });
      b.on('exit', (c) => (c === 0 ? ok() : fail(new Error(`next build exited ${c}`))));
    });
  }
  run('pnpm', ['exec', 'next', 'start', '-p', String(PORTS.console), '-H', '127.0.0.1'], pub, consoleDir, 'console');
  await Promise.all([waitHttp(`http://127.0.0.1:${PORTS.console}/console`), waitHttp(`http://127.0.0.1:${PORTS.attestor}/v1/pubkey`)]);

  // 4. drive it
  // the preinstalled Playwright resolves at runtime; it is not a dependency of this package
  const { chromium } = createRequire(import.meta.url)('playwright') as { chromium: { launch(): Promise<any> } };
  const browser = await chromium.launch();
  const ctx = await browser.newContext({ viewport: { width: 360, height: 780 }, deviceScaleFactor: 2, acceptDownloads: true });
  const page = await ctx.newPage();
  const errors: string[] = [];
  page.on('pageerror', (e: Error) => errors.push(e.message));
  const shot = (n: string) => page.screenshot({ path: `${SHOTS}/${n}.png`, fullPage: true });
  const nav = (name: string) => page.getByRole('navigation', { name: 'Console', exact: true }).getByRole('link', { name, exact: true }).click();
  const T = { timeout: 30_000 };

  await page.goto(`http://127.0.0.1:${PORTS.console}/console`);
  await page.locator('textarea[name=dev-mnemonic]').fill(human.mnemonic);
  await page.getByRole('button', { name: 'Use mnemonic' }).click();
  await page.getByTestId('checked-address').filter({ hasText: address }).waitFor(T);
  await page.getByTestId('me-id-status').filter({ hasText: 'ME ID found, not bound' }).waitFor(T);
  await shot('1-bind-before');
  await page.getByRole('button', { name: 'Bind ME ID' }).click();
  await page.getByTestId('tx-ok').waitFor(T);
  await page.getByTestId('me-id-status').filter({ hasText: 'Verified human' }).waitFor(T);
  await shot('2-bind-after');
  log('bound');

  await nav('Agents');
  await page.locator('input[name=count]').fill('3');
  await page.getByRole('button', { name: 'pay', exact: true }).first().click();
  await page.locator('input[name=cap]').fill('0.05');
  await page.getByRole('button', { name: 'Create 3 agents' }).click();
  await page.getByTestId('keys-once').waitFor(T);
  await shot('3-keys-once');
  const [download] = await Promise.all([page.waitForEvent('download'), page.getByRole('link', { name: /Download agents\.json/ }).click()]);
  const file = JSON.parse(readFileSync((await download.path())!, 'utf8')) as { owner: string; agents: Array<{ label: string; agent_pubkey: string; private_key: string }> };
  if (file.owner !== address || file.agents.length !== 3) throw new Error('agents.json has the wrong owner or count');
  for (const a of file.agents) if (pubkeyFromPrivate(a.private_key) !== a.agent_pubkey) throw new Error('agents.json key mismatch');
  // in-app navigation asks first while keys are on screen; declining keeps them
  let asked = '';
  page.once('dialog', (d: { message(): string; dismiss(): Promise<void> }) => {
    asked = d.message();
    void d.dismiss();
  });
  await nav('Usage');
  await page.getByTestId('keys-once').waitFor(T);
  if (!/not saved anywhere/.test(asked)) throw new Error('leaving the page with unsaved keys did not ask first');
  if (!new URL(page.url()).pathname.endsWith('/console/agents')) throw new Error(`navigated away with unsaved keys: ${page.url()}`);
  // keys come before the tx: nothing is registered until the human confirms they saved them
  const registerBtn = page.getByRole('button', { name: 'Register 3 agents' });
  if (!(await registerBtn.isDisabled())) throw new Error('Register is enabled before "I saved the keys" is ticked');
  await page.getByLabel('I saved the keys').check();
  await registerBtn.click();
  await page.getByTestId('keys-once').getByTestId('tx-ok').waitFor(T);
  await page.getByRole('button', { name: 'Done' }).click();
  await page.locator('[data-testid=agent-row][data-status=active]').nth(2).waitFor(T);
  if (await page.getByText(file.agents[0]!.private_key).count()) throw new Error('private key still on screen after Done');
  await shot('4-agents');
  log('3 agents registered; keys downloaded once');

  await nav('Allowance');
  await page.getByRole('tab', { name: 'Set cap' }).click();
  await page.locator('input[name=amount]').fill('0.1');
  await page.locator('form button[type=submit]').click();
  await page.getByTestId('human-cap').filter({ hasText: '0.1 MEC' }).waitFor(T);
  await page.getByRole('tab', { name: 'Deposit' }).click();
  await page.locator('input[name=amount]').fill('1');
  await page.locator('form button[type=submit]').click();
  await page.getByTestId('vault-balance').filter({ hasText: /^1$/ }).waitFor(T);
  await shot('5-allowance');
  log('cap 0.1 MEC, vault 1 MEC');

  await nav('Usage');
  await page.getByTestId('rep-score').filter({ hasText: '500' }).waitFor(T);
  await page.getByTestId('service-usage').filter({ hasText: 'of 2 units per day' }).waitFor(T);
  await shot('6-usage');
  log('usage + reputation shown');

  await nav('Kill');
  await page.getByTestId('kill-active').filter({ hasText: /^3$/ }).waitFor(T);
  await shot('7-kill-before');
  await page.getByTestId('kill-button').click();
  await page.getByTestId('kill-confirm').click();
  await page.getByTestId('tx-ok').waitFor(T);
  await page.getByTestId('kill-active').filter({ hasText: /^0$/ }).waitFor(T);
  await shot('8-kill-after');

  // 5. the chain agrees
  const q = await CosmWasmClient.create(await cometClient(env.PENTOS_RPC!));
  const agents = (await q.queryContractSmart(env.PENTOS_CONTRACT!, { agents_of: { owner: address, limit: 30 } })) as AgentView[];
  q.disconnect();
  if (agents.length !== 3 || agents.some((a) => a.valid || a.reason !== 'epoch')) throw new Error(`agents not killed: ${JSON.stringify(agents)}`);
  if (agents.some((a) => !a.scopes.includes('pay') || a.daily_spend_cap !== '50000')) throw new Error('scopes or cap not as entered');
  if (errors.length) throw new Error(`page errors: ${errors.join('; ')}`);
  log('kill switch: all 3 agents invalid (epoch) on-chain');
  log(`screenshots in ${SHOTS}`);
  await browser.close();
  gw.close();
}

main()
  .then(() => {
    log('OK');
    for (const p of procs) p.kill('SIGTERM');
    process.exit(0);
  })
  .catch((e) => {
    console.error('[smoke] FAILED', e);
    for (const p of procs) p.kill('SIGTERM');
    process.exit(1);
  });
