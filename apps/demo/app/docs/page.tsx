import type { Metadata } from 'next';
import Link from 'next/link';
import type { ReactNode } from 'react';
import { DocsToc, type TocGroup } from '@/components/docs/toc';
import { RUN_STATS } from '@/lib/run-stats';

export const metadata: Metadata = {
  title: 'Docs · Pentos',
  description:
    'How Pentos works and how to use it: the human console, the gateway middleware, the agent SDK, the MCP server, the contract, the APIs and every error code.',
};

const REPO = 'https://github.com/linoxbt/Pentos';
const BLOB = `${REPO}/blob/main`;
const TREE = `${REPO}/tree/main`;

const CONTRACT = 'me1z6lp7ddyvdcufvm4rw2xe2ppsgctvymjrk0n6anprxchu0ult2kstwnk5j';
const RPC = 'https://beta-hub-26657.explorer-testnet.me';
const REST = 'https://beta-hub-1317.explorer-testnet.me';
const ATTESTOR = 'https://attestor-production-5ed7e712.up.railway.app';
const RELAYER = 'https://relayer-production-77076a56.up.railway.app';
/** TicketDrop's registered origin: a long-running server, so its websocket stays open */
const TICKETDROP = 'https://ticketdrop-production.up.railway.app';

const TOC: readonly TocGroup[] = [
  {
    title: 'Start here',
    items: [
      { id: 'introduction', label: 'Introduction' },
      { id: 'how-it-works', label: 'How it works' },
      { id: 'quickstart', label: 'Quickstart' },
    ],
  },
  {
    title: 'Concepts',
    items: [
      { id: 'console', label: 'The human console' },
      { id: 'quota', label: 'Shared quota' },
      { id: 'kill-switch', label: 'Kill switch' },
      { id: 'payments', label: 'Spending caps and payments' },
      { id: 'receipts', label: 'Receipts' },
      { id: 'reputation', label: 'Reports and reputation' },
    ],
  },
  {
    title: 'Integrate',
    items: [
      { id: 'gateway', label: 'Gateway middleware' },
      { id: 'policy', label: 'Service policy' },
      { id: 'sdk', label: 'Agent SDK' },
      { id: 'mcp', label: 'MCP server' },
    ],
  },
  {
    title: 'Reference',
    items: [
      { id: 'contract', label: 'Contract messages' },
      { id: 'signatures', label: 'Signed payloads' },
      { id: 'attestor', label: 'Attestor API' },
      { id: 'relayer', label: 'Relayer API' },
      { id: 'errors', label: 'Error codes' },
      { id: 'network', label: 'Network and deployment' },
    ],
  },
  {
    title: 'Trust',
    items: [
      { id: 'security', label: 'Security model' },
      { id: 'run-records', label: 'Run records' },
    ],
  },
];

/* ---------------- building blocks ---------------- */

function Section({ id, eyebrow, title, children }: { id: string; eyebrow?: string; title: string; children: ReactNode }) {
  return (
    <section id={id} className="scroll-mt-32 border-t border-line pt-12 first:border-0 first:pt-0 lg:scroll-mt-20">
      {eyebrow && <div className="font-mono text-[11px] tracking-wider text-brand uppercase">{eyebrow}</div>}
      <h2 className="mt-2 text-2xl font-semibold tracking-tight text-ink sm:text-3xl">
        <a href={`#${id}`} className="group">
          {title}
          <span className="ml-2 text-faint opacity-0 transition-opacity group-hover:opacity-100" aria-hidden>
            #
          </span>
        </a>
      </h2>
      <div className="mt-5 space-y-4 text-[15px] leading-relaxed text-ink-2">{children}</div>
    </section>
  );
}

function H3({ id, children }: { id?: string; children: ReactNode }) {
  return (
    <h3 id={id} className="scroll-mt-32 pt-4 text-lg font-semibold tracking-tight text-ink lg:scroll-mt-20">
      {children}
    </h3>
  );
}

function C({ children }: { children: ReactNode }) {
  return <code className="rounded-md border border-line bg-canvas px-1.5 py-0.5 font-mono text-[0.85em] break-words text-ink">{children}</code>;
}

function Code({ title, children }: { title?: string; children: string }) {
  return (
    <div className="overflow-hidden rounded-xl border border-line bg-[#14161b]">
      {title && <div className="border-b border-white/10 px-4 py-2 font-mono text-[11px] text-white/50">{title}</div>}
      <pre className="overflow-x-auto p-4 font-mono text-[12.5px] leading-relaxed text-white/90">
        <code>{children.trim()}</code>
      </pre>
    </div>
  );
}

function Table({ head, rows }: { head: string[]; rows: ReactNode[][] }) {
  return (
    <div className="overflow-x-auto rounded-xl border border-line">
      <table className="w-full min-w-[520px] text-left text-sm">
        <thead className="bg-canvas text-ink">
          <tr>
            {head.map((h) => (
              <th key={h} className="px-4 py-2.5 font-medium">
                {h}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map((r, i) => (
            <tr key={i} className="border-t border-line align-top">
              {r.map((cell, j) => (
                <td key={j} className="px-4 py-2.5 text-ink-2">
                  {cell}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function Callout({ tone = 'info', title, children }: { tone?: 'info' | 'warn'; title: string; children: ReactNode }) {
  const t = tone === 'warn' ? 'border-amber-200 bg-amber-50' : 'border-brand/25 bg-brand-soft';
  return (
    <div className={`rounded-xl border px-4 py-3 text-sm ${t}`}>
      <div className="font-medium text-ink">{title}</div>
      <div className="mt-1 text-ink-2">{children}</div>
    </div>
  );
}

function A({ href, children }: { href: string; children: ReactNode }) {
  const cls = 'font-medium text-brand underline decoration-brand/30 underline-offset-2 hover:decoration-brand';
  return href.startsWith('/') || href.startsWith('#') ? (
    <Link href={href} className={cls}>
      {children}
    </Link>
  ) : (
    <a href={href} className={cls}>
      {children}
    </a>
  );
}

function Steps({ items }: { items: Array<{ id: string; t: string; b: ReactNode }> }) {
  return (
    <ol className="grid gap-3 sm:grid-cols-2">
      {items.map((x, i) => (
        <li key={x.id} id={x.id} className="scroll-mt-32 rounded-xl border border-line bg-surface p-4 lg:scroll-mt-20">
          <div className="flex items-center gap-2">
            <span className="flex h-6 w-6 items-center justify-center rounded-full bg-brand text-xs font-semibold text-white">{i + 1}</span>
            <span className="font-semibold text-ink">{x.t}</span>
          </div>
          <div className="mt-2 text-sm leading-relaxed text-muted">{x.b}</div>
        </li>
      ))}
    </ol>
  );
}

function Cards({ items }: { items: Array<{ href: string; t: string; b: string }> }) {
  return (
    <div className="grid gap-3 sm:grid-cols-3">
      {items.map((x) => (
        <Link key={x.t} href={x.href} className="group rounded-xl border border-line bg-surface p-4 transition hover:border-brand/50 hover:shadow-[0_10px_30px_-18px] hover:shadow-brand/50">
          <div className="font-semibold text-ink">
            {x.t} <span className="text-brand transition-transform group-hover:translate-x-0.5">→</span>
          </div>
          <div className="mt-1 text-sm text-muted">{x.b}</div>
        </Link>
      ))}
    </div>
  );
}

/* ---------------- code samples ---------------- */

const GATEWAY_SNIPPET = `
import { createPentosGuard } from '@pentos/gateway';
import { pentosExpress } from '@pentos/gateway/express'; // or /fastify, or /next (withPentos)

const guard = await createPentosGuard({   // refuses to start if the policy hash differs from the chain
  policy,                                 // your pentos.json
  chain: { chainId, rpc, ws },
  contract,
  redis: { url: process.env.REDIS_URL },  // or Upstash: { url, token }
});

app.use(pentosExpress(guard));            // also serves /.well-known/pentos.json

app.post('/tickets', (req, res) => {
  // req.pentos = { didHash, agent, scopes, remaining, resetsAt, reputation, ... }
  res.status(201).json({ remaining: req.pentos.remaining });
});
`;

const NEXT_SNIPPET = `
// app/tickets/route.ts
import { withPentos } from '@pentos/gateway/next';
import { guard } from '@/lib/guard';

export const POST = withPentos(async (req) => {
  const { qty } = await req.json();          // the body is the exact bytes that were verified
  return Response.json({ ok: true, remaining: req.pentos.remaining }, { status: 201 });
}, guard);                                   // a 5xx answer or a throw refunds the quota
`;

const POLICY_SNIPPET = `
{
  "pentos": "1",
  "service_id": "ticketdrop",
  "routes": {
    "POST /tickets":  { "scope": "tickets:buy",    "cost": 1 },
    "GET /attendees": { "scope": "attendees:read", "cost": 0 }
  },
  "per_human": { "window": "1d", "units": 2 },
  "per_agent": { "window": "1d", "units": 2 },
  "min_reputation": 300,
  "require_bound": true
}
`;

const REGISTER_SNIPPET = `
pnpm service:register --policy ./pentos.json --url https://your.service --verify
`;

const SDK_SNIPPET = `
import { PentosAgent } from '@pentos/agent';

const agent = PentosAgent.fromKey(process.env.PENTOS_AGENT_KEY!, {
  rpc: '${RPC}',
  contract: '${CONTRACT}',
  chainId: 'mechain_400-1',
  relayerUrl: '${RELAYER}',
});

// a signed request; the SDK checks on-chain that the service lives at this origin first
const res = await agent.fetch('${TICKETDROP}/tickets', {
  method: 'POST',
  body: JSON.stringify({ qty: 1 }),
});

// how much of the human's shared quota is left (consumes nothing)
const { remaining, resetsAt } = await agent.quota('${TICKETDROP}');

// a gasless payment from the human's vault, within the agent's and the human's caps
await agent.pay({ to: 'me1...', amount: '1000000' });
`;

const SDK_ERRORS = `
import { PentosError, ServiceVerificationError } from '@pentos/agent';

try {
  await agent.fetch(url, { method: 'POST', body });
} catch (e) {
  if (e instanceof ServiceVerificationError) {
    // the origin is not the one registered on-chain: nothing was signed or sent
  } else if (e instanceof PentosError && e.code === 'human_quota_exhausted') {
    console.log('back at', new Date(e.resetsAt! * 1000));
  }
}
`;

const MCP_SNIPPET = `
claude mcp add pentos \\
  -e PENTOS_AGENT_KEY=<hex private key> \\
  -e PENTOS_RPC=${RPC} \\
  -e PENTOS_CONTRACT=${CONTRACT} \\
  -e PENTOS_CHAIN_ID=mechain_400-1 \\
  -e PENTOS_RELAYER_URL=${RELAYER} \\
  -e PENTOS_ALLOWED_HOSTS=ticketdrop-production.up.railway.app \\
  -- node /abs/path/to/Pentos/packages/mcp/dist/stdio.js
`;

const MCP_HTTP = `
# Streamable HTTP at /mcp. Off loopback it requires a bearer token.
PENTOS_MCP_TOKEN=... node packages/mcp/dist/serve-http.js
`;

const PAYLOADS = `
bind:     pentos/bind/v1|{chain_id}|{contract}|{owner}|{did_hash}|{expiry}
register: pentos/reg/v1|{chain_id}|{contract}|{owner}|{agent_pubkey}
pay:      pentos/pay/v1|{chain_id}|{contract}|{agent_pubkey}|{to}|{amount}|{nonce}|{expiry}
request:  pentos/req/v1|{service_id}|{METHOD}|{path_and_query}|{sha256(body)}|{ts}|{nonce}
did:      did_hash = sha256("pentos/did/v1|" + did)
leaf:     sha256("pentos/leaf/v1|" + did_hash + "|" + units)
`;

const HEADERS = `
X-Pentos-Agent: 02ab…              # the agent's compressed secp256k1 public key (66 hex)
X-Pentos-Ts:    1765400000         # unix seconds; must be within 60 s of the gateway's clock
X-Pentos-Nonce: 9f2c…              # 32 hex characters, single use
X-Pentos-Sig:   3045…              # 128 hex: compact signature over the request payload
`;

const ERROR_BODY = `
HTTP/1.1 429 Too Many Requests
X-Pentos-Error: human_quota_exhausted

{ "error": "human_quota_exhausted", "remaining": 0, "resets_at": 1765497600,
  "principal": "a1b2c3d4", "agent": "02ab45cd67ef8901" }
`;

const LOCAL = `
pnpm install                       # dependencies, and bundles the MCP server
pnpm test                          # every TypeScript package + cargo test
pnpm devnet && pnpm devnet:deploy  # local CosmWasm chain with ME Hub settings + the contract
pnpm devnet:service                # register and verify TicketDrop
pnpm --filter @pentos/demo dev     # http://localhost:3000
pnpm e2e                           # every end-to-end suite, then the full demo three times
`;

const SWARM = `
cd apps/demo
pnpm swarm --agents 50 --mode A      # 50 API keys sweep all 20 tickets
pnpm swarm --agents 50 --mode B      # 2 sold, 48 x human_quota_exhausted
pnpm swarm --agents 50 --pay 10000   # 50 concurrent payments against a 0.1 MEC cap: exactly 10 land
pnpm swarm --scrape                  # 3 x scope_denied -> automatic report -> reputation -100
pnpm swarm --kill                    # RevokeAll while all 50 agents probe; times the refusals
`;

/* ---------------- tables ---------------- */

const GATEWAY_ERRORS: Array<[string, string, string, string]> = [
  ['400', 'non_canonical_path', 'The path is not in canonical form: dot segments, a double slash, a #, decoded escapes, or characters outside RFC 3986.', 'Send the plain path; percent-encode other characters'],
  ['401', 'missing_headers', 'One of the four X-Pentos-* headers is absent.', 'Use PentosAgent.fetch'],
  ['401', 'stale_request', 'The timestamp is more than 60 s from the gateway clock.', 'Fix the clock'],
  ['401', 'bad_signature', 'Malformed header, or the signature does not cover this service, method, path, body, ts and nonce.', 'Sign the exact bytes sent'],
  ['401', 'unknown_agent', 'The key is not registered on-chain. Checked before the nonce is claimed.', 'Register it in the console'],
  ['401', 'replayed', 'The nonce was already used within its lifetime (126 s).', 'Send a fresh nonce (the SDK does)'],
  ['401', 'revoked', 'The human revoked this agent.', 'Stop'],
  ['401', 'expired', 'The agent’s expiry passed.', 'Renew it in the console'],
  ['401', 'epoch', 'The human pressed Revoke all, or the owner was detached from its ME ID.', 'Stop'],
  ['403', 'principal_unbound', 'The human’s ME ID binding lapsed (policy has require_bound).', 'Refresh the binding'],
  ['403', 'scope_denied', 'The agent lacks the route’s scope. Three within 60 s file a Report.', 'Ask the human for the scope'],
  ['403', 'low_reputation', 'The human’s reputation is below the policy’s min_reputation.', '—'],
  ['404', 'route_not_in_policy', 'Method and path are not in the policy.', 'Check /.well-known/pentos.json'],
  ['429', 'human_quota_exhausted', 'All of this human’s agents together used the window’s units.', 'Wait until resets_at'],
  ['429', 'agent_quota_exhausted', 'This agent used its own units.', 'Wait, or use another agent'],
  ['503', 'registry_unavailable', 'The gateway cannot read the chain, has not booted, or the on-chain policy hash changed. It fails closed.', 'Retry later'],
];

const RELAYER_ERRORS: Array<[string, string, string]> = [
  ['400', 'contract error name', 'Simulation or the transaction failed in the contract: HumanCapExceeded, AgentCapExceeded, BadNonce, InsufficientVault, AgentInvalid…'],
  ['400', 'invalid_intent', 'Shape check failed; field names the problem.'],
  ['400', 'IntentExpired / InvalidSignature', 'Checked locally before simulating.'],
  ['400', 'amount_below_minimum', 'Below the relayer’s minimum (default 1000 base units).'],
  ['400', 'self_payment_refused', 'to is the paying human’s own address.'],
  ['429', 'rate_limited / agent_busy', 'Too many requests from one IP, or more than 5 intents queued behind one agent.'],
  ['429', 'principal_budget_exceeded / agent_budget_exceeded', 'The human’s or agent’s gas budget for the window is used; retry-after says when.'],
  ['502', 'chain_unavailable / broadcast_failed / tx_result_unknown', 'The node could not be reached, refused the broadcast, or the result could not be read.'],
  ['504', 'chain_timeout / broadcast_timeout / tx_timeout', 'Simulation, broadcast or the wait for the block timed out.'],
];

const CONTRACT_ERRORS: Array<[string, string]> = [
  ['Unauthorized', 'The sender is not the admin, the service operator or the agent’s owner for this message.'],
  ['InvalidSignature', 'A signature is malformed, does not verify, or is high-S.'],
  ['AttestationExpired', 'The attestation’s expiry is not within (now, now + bind_ttl_max_secs].'],
  ['DidAlreadyBound', 'The ME ID belongs to another address whose binding is live or lapsed less than a day ago.'],
  ['AddressAlreadyBound', 'The sender is already bound to a different ME ID.'],
  ['NotBound', 'The sender has no live binding.'],
  ['AgentExists', 'The key is already registered (a revoked key cannot be registered again).'],
  ['AgentInvalid', 'PaySigned from an agent that is revoked, expired, unbound, epoch-invalidated or lacks the pay scope.'],
  ['TooManyAgents / BatchTooLarge', 'Over the per-human limit, or more than 50 agents in one transaction.'],
  ['BadNonce', 'The payment nonce is not the agent’s last nonce + 1.'],
  ['AgentCapExceeded', 'The payment would take this agent over its own daily cap.'],
  ['HumanCapExceeded', 'The payment would take all of the human’s agents over the shared daily cap. The cap starts at 0.'],
  ['InsufficientVault', 'Withdrawal or payment larger than the vault.'],
  ['ServiceChanged', 'VerifyService pins do not match: the operator changed the service after the admin checked it.'],
  ['NonPayable', 'Funds were attached to a message other than Deposit or PostBond.'],
];

/* ---------------- page ---------------- */

export default function DocsPage() {
  return (
    <div className="bg-surface">
      <header className="bg-grid border-b border-line">
        <div className="mx-auto max-w-6xl px-4 py-14 sm:px-6 sm:py-20">
          <div className="font-mono text-[11px] tracking-wider text-brand uppercase">Documentation</div>
          <h1 className="mt-3 max-w-3xl text-4xl font-semibold tracking-[-0.03em] text-ink sm:text-5xl">Build with Pentos</h1>
          <p className="mt-4 max-w-2xl text-lg text-muted">
            Everything you need to bind agents to a verified human, gate a service with one middleware, and give agents a key that answers
            to someone.
          </p>
          <div className="mt-8 flex flex-wrap gap-3">
            <a href="#quickstart" className="rounded-xl bg-brand px-4 py-2.5 text-sm font-medium text-white hover:bg-brand-600">
              Quickstart
            </a>
            <a href="#gateway" className="rounded-xl border border-line bg-surface px-4 py-2.5 text-sm font-medium text-ink hover:border-brand/50">
              Protect a service
            </a>
            <a href={REPO} className="rounded-xl border border-line bg-surface px-4 py-2.5 text-sm font-medium text-ink hover:border-brand/50">
              Source on GitHub
            </a>
          </div>
        </div>
      </header>

      <div className="mx-auto max-w-6xl px-4 sm:px-6 lg:grid lg:grid-cols-[220px_minmax(0,1fr)] lg:gap-12 lg:pt-12">
        <aside>
          <DocsToc groups={TOC} />
        </aside>

        <article className="max-w-3xl space-y-14 py-10 lg:py-0 lg:pb-24">
          {/* ---------------- introduction ---------------- */}
          <Section id="introduction" eyebrow="Start here" title="Introduction">
            <p>
              Services limit and bill by API key or wallet. AI agents make keys free: one person with 50 agent keys gets 50 shares of every free
              tier, 50 seats in every queue and 50 chances to abuse a service, with nothing tying the keys back to them. Blocking agents throws away
              the legitimate ones.
            </p>
            <p>
              <strong className="text-ink">Pentos keeps agents welcome and makes them accountable.</strong> Every agent key is registered on ME Hub
              under the verified ME ID of the human who answers for it. A service sees which human stands behind each request and enforces its
              limits on that human, across every key they control. The human keeps one spending cap and one kill switch for all of them.
            </p>
            <Table
              head={['Piece', 'What it is']}
              rows={[
                ['Contract', <>A CosmWasm contract on ME Hub: bindings, agents, vaults, caps, services, receipts and reputation.</>],
                ['Attestor', <>Checks the ME Hub DID module and signs a short-lived attestation that an address holds an ME ID.</>],
                ['Gateway', <>Express, Fastify and Next.js middleware that verifies agent signatures and charges one quota per human.</>],
                ['Agent SDK', <>Signs requests and payment intents with the agent key; refuses to sign for a service at the wrong origin.</>],
                ['Relayer', <>Submits agents’ signed payments and pays the gas, so agents never hold funds.</>],
                ['MCP server', <>Gives any MCP client signed fetch, quota and pay tools, and nothing that widens its own permissions.</>],
                ['Console', <>This web app’s <A href="/console">/console</A>: bind, register agents, set caps, check usage, stop everything.</>],
              ]}
            />
            <Cards
              items={[
                { href: '#console', t: 'I run agents', b: 'Bind your ME ID and register your agents in the console.' },
                { href: '#gateway', t: 'I run a service', b: 'Put the gateway in front of your API in a few lines.' },
                { href: '#sdk', t: 'I build agents', b: 'Sign requests and payments with the SDK or MCP.' },
              ]}
            />
          </Section>

          {/* ---------------- how it works ---------------- */}
          <Section id="how-it-works" eyebrow="Start here" title="How it works">
            <p>Four steps. The rules live in one contract on ME Hub; any service enforces them with one middleware.</p>
            <Steps
              items={[
                {
                  id: 'bind',
                  t: 'Bind',
                  b: (
                    <>
                      The human connects ME Pass or Keplr. The attestor looks up their ME ID and signs an attestation; <C>BindPrincipal</C> binds
                      one address to a hash of that DID. One ME ID, one principal.
                    </>
                  ),
                },
                {
                  id: 'register',
                  t: 'Register',
                  b: (
                    <>
                      The human registers up to 50 agent keys in one <C>RegisterAgents</C> transaction, each with scopes, an expiry and an optional
                      daily cap. Every key signs its own registration.
                    </>
                  ),
                },
                {
                  id: 'gate',
                  t: 'Gate',
                  b: (
                    <>
                      Agents sign every request. The gateway resolves the key to its human and charges a quota shared by all of that human’s
                      agents, atomically.
                    </>
                  ),
                },
                {
                  id: 'revoke',
                  t: 'Revoke',
                  b: (
                    <>
                      One <C>RevokeAll</C> moves the human’s epoch and invalidates every agent. Gateways hear the event over a websocket and refuse
                      them within about a second.
                    </>
                  ),
                },
              ]}
            />
            <Code title="request flow">{`
Human ──attest──▶ Attestor ──signed attestation──▶ Human ──BindPrincipal, RegisterAgents──▶ Contract (ME Hub)
Agent ──signed request──▶ Gateway ──who owns this key? valid? reputation?──▶ Contract
                          Gateway ──atomic per-human quota (Redis Lua)──▶ 200, or 429 human_quota_exhausted
Human ──RevokeAll──▶ Contract ──wasm-revoke_all event──▶ Gateway ──▶ 401 epoch for every agent
`}</Code>
          </Section>

          {/* ---------------- quickstart ---------------- */}
          <Section id="quickstart" eyebrow="Start here" title="Quickstart">
            <H3>As a human with agents</H3>
            <ol className="list-decimal space-y-2 pl-5">
              <li>
                Get an ME ID through ME Pass KYC, and some testnet MEC from the <A href="https://www.mec.me/en-US/faucet">faucet</A>.
              </li>
              <li>
                Open <A href="/console">the console</A> in the ME Pass in-app browser, or on desktop with Keplr or Leap, and press <strong>Bind</strong>.
              </li>
              <li>
                Under <strong>Agents</strong>, generate keys (the TicketDrop preset makes 50), download them, then register them.
              </li>
              <li>
                Under <strong>Allowance</strong>, deposit MEC and set a daily cap if your agents will pay for things.
              </li>
              <li>Hand the keys to your agents (SDK or MCP). Watch usage under <strong>Usage</strong>; stop everything under <strong>Kill</strong>.</li>
            </ol>
            <H3>As a service</H3>
            <ol className="list-decimal space-y-2 pl-5">
              <li>
                Write a <A href="#policy">policy</A> listing your routes, their scopes and costs, and the per-human limits.
              </li>
              <li>
                Add the <A href="#gateway">gateway middleware</A> with a Redis URL.
              </li>
              <li>Register the service on-chain with your URL, gateway key and policy hash, and ask the admin to verify it.</li>
            </ol>
            <Code title="terminal">{REGISTER_SNIPPET}</Code>
            <H3>Run everything locally</H3>
            <p>
              A local CosmWasm devnet (wasmd with ME Hub settings: prefix <C>me</C>, denom <C>umec</C>) runs every end-to-end test. You need Node 20+,
              pnpm, Rust 1.78 and Docker. Setup details are in <A href={`${BLOB}/docs/DEVNET.md`}>DEVNET.md</A>.
            </p>
            <Code title="terminal">{LOCAL}</Code>
          </Section>

          {/* ---------------- console ---------------- */}
          <Section id="console" eyebrow="Concepts" title="The human console">
            <p>
              <A href="/console">/console</A> is where a human manages their agents. It is built for a 360 px phone screen so it works inside the ME
              Pass in-app browser, and it also works with Keplr or Leap on desktop. Connect from the <strong>Connect</strong> button in the header: the
              wallet is remembered and reconnected on your next visit, and switching accounts in the wallet switches the console too. Every action is a
              transaction you sign in your wallet; Pentos never holds your keys.
            </p>
            <Table
              head={['Screen', 'What it does']}
              rows={[
                [<strong key="b">Bind</strong>, 'Shows whether your address holds an ME ID, and binds or refreshes the binding through the attestor.'],
                [<strong key="a">Agents</strong>, 'Generates keys in your browser, shows them for download before anything is broadcast, registers up to 50 per transaction, and edits or revokes them.'],
                [<strong key="l">Allowance</strong>, 'Vault balance, today’s spend against the shared cap, deposit, withdraw and set the cap.'],
                [<strong key="u">Usage</strong>, 'Your reputation and per-service usage. Verifies the gateway’s Merkle proof in the browser against the on-chain root.'],
                [<strong key="k">Kill</strong>, 'Lists active agents and the “Stop all agents” button (RevokeAll).'],
              ]}
            />
            <Callout title="Keep your agent keys">
              Agent private keys are generated in your browser and never leave it. Download them before registering; the console cannot show them again.
            </Callout>
          </Section>

          {/* ---------------- quota ---------------- */}
          <Section id="quota" eyebrow="Concepts" title="Shared quota">
            <p>
              A policy sets limits <strong>per human</strong> and, optionally, per agent. Two tickets per human means two, whether the human sends one
              agent or fifty. Each request runs one Redis Lua script that checks and charges the human counter and the agent counter together, so 200
              concurrent requests from the same human never oversell.
            </p>
            <ul className="list-disc space-y-1.5 pl-5">
              <li>Windows are fixed (for example <C>1d</C>); the response says what is left and when the window resets.</li>
              <li>If your handler fails with a 5xx, the units are refunded.</li>
              <li>Every gateway instance shares the same counters, so scaling out does not raise the limit.</li>
              <li>
                Agents can read their remaining quota without spending any: <C>agent.quota(baseUrl)</C> or <C>GET /pentos/v1/human/{'{did_hash}'}</C>.
              </li>
            </ul>
            <p>
              In the recorded runs, one human’s 50 agents bought exactly 2 tickets and the other 48 got <C>human_quota_exhausted</C>, while a second
              human could still buy. With per-key limits (Mode A), the same 50 keys bought all 20.
            </p>
          </Section>

          {/* ---------------- kill switch ---------------- */}
          <Section id="kill-switch" eyebrow="Concepts" title="Kill switch">
            <p>
              <C>RevokeAll</C> bumps the human’s epoch in one transaction. Every agent registered under the old epoch becomes invalid at once, on every
              service. You can also revoke a single agent with <C>RevokeAgent</C>.
            </p>
            <ul className="list-disc space-y-1.5 pl-5">
              <li>Gateways subscribe to contract events over a websocket and evict revoked agents from their cache immediately.</li>
              <li>If the websocket drops, they fall back to polling; revoked agents are never served from cache.</li>
              <li>The contract refuses payments from invalidated agents too, so the cap cannot be spent after a kill.</li>
            </ul>
            <Callout tone="warn" title="Serverless hosts">
              A serverless function is frozen between requests, so it cannot keep a websocket open. There the gateway learns about revocations by
              polling the chain every 2 s while it serves, and checks the chain again after any idle pause, so revoked agents are refused within a few
              seconds rather than about one. That is why the hosted TicketDrop gateway runs as a long-lived server on Railway
              (<A href={TICKETDROP}>{TICKETDROP.replace('https://', '')}</A>) rather than on Vercel with the rest of this site.
            </Callout>
            <p>
              On the devnet, from the broadcast to all 50 agents refused took {RUN_STATS.killAllRange} s across {RUN_STATS.runs} recorded runs, including
              the wait for the block.
            </p>
          </Section>

          {/* ---------------- payments ---------------- */}
          <Section id="payments" eyebrow="Concepts" title="Spending caps and payments">
            <p>
              Agents never hold money. A human deposits MEC into their vault in the contract and sets a shared daily cap with <C>SetHumanCap</C>. Each
              agent can also have its own daily cap. An agent pays by signing a payment intent; the <A href="#relayer">relayer</A> submits it and pays
              the gas.
            </p>
            <ul className="list-disc space-y-1.5 pl-5">
              <li>
                The contract checks the agent’s signature, nonce, expiry (at most a day), the <C>pay</C> scope, the agent cap and the human cap.
              </li>
              <li>
                The human cap starts at <strong>0</strong> on purpose: no agent can pay until the human sets one.
              </li>
              <li>Caps reset daily (UTC). Concurrent payments are serialised by the chain, so the cap is exact.</li>
            </ul>
            <p>
              In the recorded runs, 50 concurrent payments of 0.01 MEC against a 0.1 MEC cap landed exactly 10; the other 40 reverted with{' '}
              <C>HumanCapExceeded</C>.
            </p>
            <Callout title="ME Hub units">
              MEC has 8 decimals: 1 MEC = 100,000,000 umec. Amounts in the SDK, relayer and contract are in umec.
            </Callout>
          </Section>

          {/* ---------------- receipts ---------------- */}
          <Section id="receipts" eyebrow="Concepts" title="Receipts">
            <p>
              At the end of each epoch the gateway builds a Merkle tree of how many units each human used and posts the root with{' '}
              <C>SubmitReceipt</C>. Anyone can fetch their own leaf and proof and check it against the on-chain root:
            </p>
            <Code title="proof">{`GET /pentos/v1/proof/{epoch}/{did_hash}\n\nleaf = sha256("pentos/leaf/v1|" + did_hash + "|" + units)`}</Code>
            <p>
              The console’s <strong>Usage</strong> screen does this check in your browser. A service cannot quietly bill you for units it never posted,
              and the receipt only reveals totals, not who else used the service.
            </p>
          </Section>

          {/* ---------------- reputation ---------------- */}
          <Section id="reputation" eyebrow="Concepts" title="Reports and reputation">
            <p>
              Reputation is a score from 0 to 1000, computed on-chain from facts only. A new human starts at 500 and gains 2 points per day bound,
              up to 300. When an agent keeps calling routes outside its scope (3 <C>scope_denied</C> within 60 s), the gateway files a <C>Report</C>{' '}
              on-chain with a hash of the canonical evidence, which it keeps for 90 days.
            </p>
            <Code title="score">{`score = clamp(500 + min(2 × tenure_days, 300) − 100 × reports − 20 × revocations, 0, 1000)\n      = 0 while the ME ID binding has lapsed`}</Code>
            <ul className="list-disc space-y-1.5 pl-5">
              <li>Reputation follows the ME ID, not the address, so re-binding does not reset it.</li>
              <li>Only verified services count, at most one strike per service, human and day.</li>
              <li>The admin can void a mistaken report with <C>VoidReport</C>.</li>
              <li>
                Services can refuse low-reputation humans with <C>min_reputation</C> in their <A href="#policy">policy</A>.
              </li>
            </ul>
          </Section>

          {/* ---------------- gateway ---------------- */}
          <Section id="gateway" eyebrow="Integrate" title="Gateway middleware">
            <p>
              <C>@pentos/gateway</C> verifies each request, resolves the agent on-chain and charges the shared quota before your handler runs. Adapters
              exist for Express, Fastify and Next.js route handlers. Source:{' '}
              <A href={`${TREE}/packages/gateway`}>packages/gateway</A>.
            </p>
            <Code title="server.ts (Express)">{GATEWAY_SNIPPET}</Code>
            <Code title="Next.js route handler">{NEXT_SNIPPET}</Code>
            <H3>What it does on every request</H3>
            <ul className="list-disc space-y-1.5 pl-5">
              <li>
                <strong>Verifies</strong> the signature, timestamp and canonical path, then resolves the key on-chain (cached 20 s) before claiming the
                nonce, so forged requests cannot burn nonces.
              </li>
              <li>
                <strong>Charges</strong> the per-human and per-agent quotas in one atomic Lua script shared by every instance, and refunds them on a 5xx.
              </li>
              <li>
                <strong>Watches</strong> the chain over a websocket and evicts agents on revocation, registration, binding and report events. It fails
                closed (<C>503 registry_unavailable</C>) when the chain is unreachable for 30 s.
              </li>
              <li>
                <strong>Posts receipts</strong> each epoch and serves proofs at <C>/pentos/v1/proof/…</C>.
              </li>
              <li>
                <strong>Reports</strong> agents that repeatedly call routes outside their scope.
              </li>
            </ul>
            <H3>Headers agents send</H3>
            <Code title="request headers">{HEADERS}</Code>
            <p>
              The signature covers the <A href="#signatures">request payload</A>: service ID, method, path and query, the SHA-256 of the body, timestamp
              and nonce. Body-rewriting middleware in front of the gateway will break signatures.
            </p>
          </Section>

          {/* ---------------- policy ---------------- */}
          <Section id="policy" eyebrow="Integrate" title="Service policy">
            <p>
              A policy is a small JSON file. Its SHA-256 hash is stored on-chain when you register the service, and the gateway refuses to start if its
              copy differs, so agents and humans can see exactly the rules they are held to at <C>/.well-known/pentos.json</C>.
            </p>
            <Code title="pentos.json (TicketDrop’s live policy)">{POLICY_SNIPPET}</Code>
            <Table
              head={['Field', 'Meaning']}
              rows={[
                [<C key="s">service_id</C>, '3 to 48 characters of [a-z0-9-]; must match the on-chain registration.'],
                [<C key="r">routes</C>, '"METHOD /path" → the scope an agent needs and the units it costs. Unlisted routes get route_not_in_policy.'],
                [<C key="h">per_human</C>, 'Units all of one human’s agents may use per window.'],
                [<C key="a">per_agent</C>, 'Units one agent may use per window (optional).'],
                [<C key="m">min_reputation</C>, 'Refuse humans below this score with low_reputation.'],
                [<C key="b">require_bound</C>, 'Refuse humans whose ME ID binding has lapsed (principal_unbound).'],
              ]}
            />
            <Callout tone="warn" title="Changing a policy">
              <C>UpdatePolicy</C> that changes the URL or gateway key clears the service’s verified flag. Ask the admin to verify again; verification
              pins the URL, key and policy hash so they cannot be swapped mid-check.
            </Callout>
          </Section>

          {/* ---------------- sdk ---------------- */}
          <Section id="sdk" eyebrow="Integrate" title="Agent SDK">
            <p>
              <C>@pentos/agent</C> holds one agent key and signs requests and payments with it. Source:{' '}
              <A href={`${TREE}/packages/agent`}>packages/agent</A>.
            </p>
            <Code title="agent.ts">{SDK_SNIPPET}</Code>
            <Table
              head={['Method', 'Does']}
              rows={[
                [<C key="g">PentosAgent.generate(opts)</C>, 'A new random key (register it in the console before use).'],
                [<C key="f">PentosAgent.fromKey(hex, opts)</C>, 'Load an existing agent key.'],
                [<C key="fe">agent.fetch(url, init)</C>, 'A signed request. Pentos refusals throw PentosError with status, code, remaining and resetsAt.'],
                [<C key="q">agent.quota(baseUrl)</C>, 'Remaining shared quota and reset time, without spending any.'],
                [<C key="p">agent.pay({'{ to, amount }'})</C>, 'A gasless payment through the relayer, within the agent’s and the human’s caps.'],
                [<C key="s">agent.status()</C>, 'The agent’s on-chain record: owner, scopes, expiry, validity.'],
              ]}
            />
            <H3>Service verification</H3>
            <p>
              Before signing anything, the SDK checks on-chain that the service ID is registered at the origin being called. If not, it throws{' '}
              <C>ServiceVerificationError</C> and sends nothing, so a host cannot claim another service’s identity and replay signed requests. Signed
              requests never follow redirects unless asked to.
            </p>
            <Code title="handling errors">{SDK_ERRORS}</Code>
          </Section>

          {/* ---------------- mcp ---------------- */}
          <Section id="mcp" eyebrow="Integrate" title="MCP server">
            <p>
              <C>@pentos/mcp</C> turns any MCP client (Claude Code, Claude Desktop and others) into a Pentos agent. The server holds the key; the model
              only calls tools. Source: <A href={`${TREE}/packages/mcp`}>packages/mcp</A>.
            </p>
            <Table
              head={['Tool', 'Does']}
              rows={[
                [<C key="w">pentos_whoami</C>, 'The agent’s key, owner, scopes and validity.'],
                [<C key="d">pentos_discover {'{base_url}'}</C>, 'The service’s /.well-known/pentos.json.'],
                [<C key="f">pentos_fetch {'{url, method, headers?, body?}'}</C>, 'A signed request; refusals come back as pentos_error.'],
                [<C key="q">pentos_quota {'{base_url}'}</C>, 'Remaining quota, without consuming any.'],
                [<C key="p">pentos_pay {'{to, amount_umec, memo?}'}</C>, 'Pays through the relayer (needs the pay scope).'],
              ]}
            />
            <p>
              There are no register, revoke or withdraw tools: those need the human’s signature, so a model can never widen its own permissions.
              Requests only reach hosts in <C>PENTOS_ALLOWED_HOSTS</C>, and the model cannot set <C>X-Pentos-*</C> headers.
            </p>
            <Code title="Claude Code (stdio)">{MCP_SNIPPET}</Code>
            <Code title="HTTP transport">{MCP_HTTP}</Code>
            <Callout title="Not on npm yet">
              The <C>@pentos/*</C> packages are not published yet. Clone the repository and run <C>pnpm install</C>, which builds the MCP server.
            </Callout>
          </Section>

          {/* ---------------- contract ---------------- */}
          <Section id="contract" eyebrow="Reference" title="Contract messages">
            <p>
              One CosmWasm contract (crate 0.4.0) with 23 execute messages, 13 queries and <C>wasm-*</C> events. Source:{' '}
              <A href={`${TREE}/contracts/pentos`}>contracts/pentos</A>.
            </p>
            <Table
              head={['Area', 'Messages']}
              rows={[
                ['Identity', <><C>BindPrincipal</C> <C>RefreshBinding</C> <C>Unbind</C> (admin) <C>AllowRebind</C> (admin)</>],
                ['Agents', <><C>RegisterAgents</C> (1–50 per tx) <C>UpdateAgent</C> <C>RevokeAgent</C> <C>RevokeAll</C></>],
                ['Money', <><C>Deposit</C> <C>Withdraw</C> <C>SetHumanCap</C> <C>PaySigned</C> <C>PostBond</C> <C>WithdrawBond</C></>],
                ['Services', <><C>RegisterService</C> <C>UpdatePolicy</C> <C>VerifyService</C> (admin, pinned) <C>SubmitReceipt</C></>],
                ['Accountability', <><C>Report</C> <C>VoidReport</C> (admin)</>],
                ['Administration', <><C>UpdateConfig</C> <C>ProposeAdmin</C> <C>AcceptAdmin</C></>],
              ]}
            />
            <p>
              Every message except <C>Deposit</C> and <C>PostBond</C> refuses attached funds. Where the contract deliberately differs from the original
              spec is explained in <A href={`${BLOB}/docs/DESIGN.md`}>DESIGN.md</A>.
            </p>
          </Section>

          {/* ---------------- signatures ---------------- */}
          <Section id="signatures" eyebrow="Reference" title="Signed payloads">
            <p>
              All signatures are secp256k1 over <C>sha256(utf8(payload))</C>, 64-byte compact, hex encoded, with high-S rejected. Payloads are
              domain-separated, and the ones checked on-chain are bound to the chain ID and contract address.
            </p>
            <Code title="payload formats">{PAYLOADS}</Code>
            <p>
              The TypeScript builders live in <A href={`${TREE}/packages/shared/src`}>packages/shared</A> and the Rust ones in{' '}
              <A href={`${BLOB}/contracts/pentos/src/sig.rs`}>sig.rs</A>. Both test suites check the same golden vectors, including byte-identical
              RFC 6979 signatures. Fields may not contain <C>|</C>.
            </p>
          </Section>

          {/* ---------------- attestor ---------------- */}
          <Section id="attestor" eyebrow="Reference" title="Attestor API">
            <p>
              Hosted at <A href={ATTESTOR}>{ATTESTOR.replace('https://', '')}</A>. It reads the ME Hub DID module over REST and signs a bind attestation
              for addresses that hold an ME ID.
            </p>
            <Table
              head={['Endpoint', 'Returns']}
              rows={[
                [<C key="a">POST /v1/attest {'{address}'}</C>, 'A signed attestation (DID hash, expiry, signature), or 404 no_me_id.'],
                [<C key="p">GET /v1/pubkey</C>, 'The attestor’s public key; must match the contract’s attestor_pubkey.'],
                [<C key="h">GET /healthz</C>, 'Chain, contract and DID source.'],
              ]}
            />
          </Section>

          {/* ---------------- relayer ---------------- */}
          <Section id="relayer" eyebrow="Reference" title="Relayer API">
            <p>
              Hosted at <A href={RELAYER}>{RELAYER.replace('https://', '')}</A>. It validates signed payment intents locally, simulates them, and
              broadcasts them in order, paying the fee. It limits gas per human and per agent over a rolling window.
            </p>
            <Table
              head={['Endpoint', 'Returns']}
              rows={[
                [
                  <C key="p">POST /v1/pay {'{agent_pubkey, to, amount, nonce, expiry, sig}'}</C>,
                  '200 {tx_hash, height, gas_used}, or an error from the table below.',
                ],
                [<C key="s">GET /v1/status</C>, 'Relayer address, balance, queue, limits and stats.'],
                [<C key="h">GET /healthz</C>, '{ok: true}'],
              ]}
            />
          </Section>

          {/* ---------------- errors ---------------- */}
          <Section id="errors" eyebrow="Reference" title="Error codes">
            <p>
              Every gateway refusal is JSON and carries the code in the <C>X-Pentos-Error</C> header. <C>principal</C> is the first 8 hex characters of the
              human’s DID hash. The SDK turns these into <C>PentosError</C>.
            </p>
            <Code title="example">{ERROR_BODY}</Code>
            <H3 id="errors-gateway">Gateway</H3>
            <Table
              head={['HTTP', 'Code', 'Meaning', 'What to do']}
              rows={GATEWAY_ERRORS.map(([s, c, m, d]) => [
                s,
                <span key={c} id={c} className="scroll-mt-32 lg:scroll-mt-20">
                  <C>{c}</C>
                </span>,
                m,
                d,
              ])}
            />
            <H3 id="errors-relayer">Relayer</H3>
            <Table head={['HTTP', 'Reason', 'Meaning']} rows={RELAYER_ERRORS.map(([s, c, m]) => [s, <C key={c}>{c}</C>, m])} />
            <H3 id="errors-contract">Contract (most common)</H3>
            <Table head={['Error', 'Meaning']} rows={CONTRACT_ERRORS.map(([c, m]) => [<C key={c}>{c}</C>, m])} />
            <p>
              The complete list, including the web app’s own responses and every contract error, is in{' '}
              <A href={`${BLOB}/docs/ERRORS.md`}>ERRORS.md</A>.
            </p>
          </Section>

          {/* ---------------- network ---------------- */}
          <Section id="network" eyebrow="Reference" title="Network and deployment">
            <p>Pentos runs on the ME Hub testnet. Every transaction hash is in the runbook and in deployments/testnet.json.</p>
            <Table
              head={['', 'Value']}
              rows={[
                ['Chain ID', <C key="c">mechain_400-1</C>],
                ['RPC', <C key="r">{RPC}</C>],
                ['REST', <C key="re">{REST}</C>],
                ['Contract', <C key="ct">{CONTRACT}</C>],
                ['Demo service', <><C>ticketdrop</C>, registered and verified at <A href={TICKETDROP}>{TICKETDROP.replace('https://', '')}</A> (Railway)</>],
                ['Attestor', <C key="a">{ATTESTOR}</C>],
                ['Relayer', <C key="rl">{RELAYER}</C>],
                ['Denom', <><C>umec</C>, 8 decimals</>],
              ]}
            />
            <ul className="list-disc space-y-1.5 pl-5">
              <li>
                <strong>Minimum fee.</strong> ME Hub refuses any fee below a flat 10,000 umec, whatever the gas. Every Pentos sender applies that floor.
              </li>
              <li>
                <strong>RPC fallback.</strong> When the public RPC refuses JSON-RPC POST requests, Pentos clients retry over GET automatically.
              </li>
            </ul>
            <p>
              To deploy your own copy, follow <A href={`${BLOB}/docs/RUNBOOK.md`}>RUNBOOK.md</A>. Every environment variable is listed with its default
              in <A href={`${BLOB}/.env.example`}>.env.example</A>.
            </p>
          </Section>

          {/* ---------------- security ---------------- */}
          <Section id="security" eyebrow="Trust" title="Security model">
            <ul className="list-disc space-y-2 pl-5">
              <li>
                <strong>Key possession.</strong> Every agent key signs its own registration; nobody can register a key they do not hold.
              </li>
              <li>
                <strong>Replay protection.</strong> Requests carry a timestamp and a single-use nonce, and are bound to the service, method, canonical
                path and body hash.
              </li>
              <li>
                <strong>Service binding.</strong> Agents only sign for a service at the origin registered on-chain.
              </li>
              <li>
                <strong>Least privilege for models.</strong> The MCP server never exposes the key or any action that needs the human’s signature.
              </li>
              <li>
                <strong>Fail closed.</strong> Revoked agents are never served from cache; when the chain is unreachable the gateway refuses rather than
                guessing.
              </li>
              <li>
                <strong>Abuse resistance.</strong> Only verified services affect reputation, at most one strike per service, human and day; the admin can
                void a report or reverse an unbind.
              </li>
              <li>
                <strong>Front-running protection.</strong> Verification pins the gateway key, URL and policy hash.
              </li>
              <li>
                <strong>Funds.</strong> Payment intents expire within a day and caps are enforced on-chain.
              </li>
            </ul>
            <p>
              How strongly one ME ID maps to one person is up to ME ID’s own verification. The attestor only signs for an active ME ID, the contract
              allows one principal per DID and one DID per address, and bindings expire so they are re-checked.
            </p>
          </Section>

          {/* ---------------- run records ---------------- */}
          <Section id="run-records" eyebrow="Trust" title="Run records">
            <p>
              The full demo ran {RUN_STATS.runs} times on a local CosmWasm devnet with ME Hub settings, each with fresh humans and its own service. Every
              assertion passed and the outcomes were identical.
            </p>
            <Table
              head={['Scene', 'Result']}
              rows={[
                ['Mode A: 50 API keys × 2 tries', '20 sold, 80 sold_out'],
                ['Mode B: one human’s 50 agents', '2 ok, 48 human_quota_exhausted; a second human: ok, ok'],
                ['MCP agent of the same human', '429 human_quota_exhausted'],
                ['50 payments of 0.01 MEC, cap 0.1 MEC', '10 ok, 40 HumanCapExceeded'],
                ['Scrape (3 × out of scope)', 'Report counted, reputation 500 → 400'],
                ['Receipt for Mode B’s epoch', '2 humans, 4 units; the proof verifies on-chain'],
                ['Kill switch', `50 of 50 refused in ${RUN_STATS.killAllRange} s`],
              ]}
            />
            <p>Reproduce them against your own devnet:</p>
            <Code title="terminal">{SWARM}</Code>
            <p>
              Timings and every transaction hash are in the <A href={`${REPO}#run-records`}>README</A>. Watch a replay on <A href="/live">/live</A>.
            </p>
            <Callout tone="warn" title="Testnet run">
              A run on ME Hub needs two humans with real ME IDs (ME Pass KYC) to bind and register agents. The recorded runs above are from the devnet.
            </Callout>
          </Section>
        </article>
      </div>
    </div>
  );
}
