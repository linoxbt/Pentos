import type { Metadata } from 'next';
import Link from 'next/link';
import type { ReactNode } from 'react';
import { HeroMock } from '@/components/landing/hero-mock';
import { RUN_STATS } from '@/lib/run-stats';
import { PentosMark } from '@/components/logo';

export const metadata: Metadata = {
  title: 'Pentos: every AI agent answers to a human',
  description:
    'Pentos binds AI agents to the verified human who answers for them. One shared quota, one spending cap and one kill switch per human, on ME Hub.',
};

const REPO = 'https://github.com/linoxbt/Pentos';

function Eyebrow({ children, dark = false }: { children: ReactNode; dark?: boolean }) {
  return (
    <span
      className={`inline-flex items-center rounded-full border px-3 py-1 text-xs font-medium ${
        dark ? 'border-white/15 bg-white/5 text-white/80' : 'border-line bg-surface text-ink-2'
      }`}
    >
      {children}
    </span>
  );
}

function Check({ children }: { children: ReactNode }) {
  return (
    <li className="flex items-start gap-2">
      <svg viewBox="0 0 24 24" className="mt-0.5 h-4 w-4 shrink-0 text-emerald-600" fill="none" stroke="currentColor" strokeWidth={2.4} strokeLinecap="round" strokeLinejoin="round" aria-hidden>
        <path d="M5 12.5l4.5 4.5L19 7.5" />
      </svg>
      <span>{children}</span>
    </li>
  );
}

/* ---------- the problem: one human, many keys ---------- */
const incidents = [
  { t: 'Key #12 bought 2 tickets', c: 'sm:top-[6%] sm:left-[3%]' },
  { t: 'Key #37 bought 2 tickets', c: 'sm:top-[6%] sm:right-[3%]' },
  { t: 'Faucet drained by one person', c: 'sm:top-[44%] sm:left-0' },
  { t: '40 payments over budget', c: 'sm:top-[44%] sm:right-0' },
  { t: 'Scraped /attendees ×3', c: 'sm:bottom-[6%] sm:left-[6%]' },
  { t: 'No way to stop them', c: 'sm:bottom-[6%] sm:right-[6%]' },
];

/* ---------- bento ---------- */
function BentoCard({ title, body, tint, href, children, className = '' }: { title: string; body: string; tint: string; href: string; children: ReactNode; className?: string }) {
  return (
    <Link
      href={href}
      className={`group flex flex-col justify-between overflow-hidden rounded-2xl border border-line p-6 transition hover:border-brand/40 hover:shadow-[0_14px_40px_-22px] hover:shadow-brand/60 ${tint} ${className}`}
    >
      <div>
        <h3 className="text-lg font-semibold tracking-tight text-ink">{title}</h3>
        <p className="mt-1.5 max-w-sm text-sm leading-relaxed text-muted">{body}</p>
        <span className="mt-3 inline-flex items-center gap-1 text-sm font-medium text-brand">
          Learn more <span className="transition-transform group-hover:translate-x-0.5" aria-hidden>→</span>
        </span>
      </div>
      <div className="mt-6">{children}</div>
    </Link>
  );
}

const faqs = [
  {
    q: 'How is this different from rate limiting by API key?',
    a: 'A key costs nothing to make, so per-key limits reward whoever runs the most keys. Pentos limits per verified human: every agent key is registered on-chain under one ME ID, and the gateway charges all of them against one shared counter.',
  },
  {
    q: 'What stops one person from using 50 ME IDs?',
    a: 'The attestor only signs a binding for an active ME ID that meets a minimum verification level, and the contract allows one principal per DID and one DID per address. Bindings expire, so they are re-checked. How strongly one ME ID maps to one person is up to ME ID’s own verification.',
  },
  {
    q: 'Do agents hold money or a wallet?',
    a: 'No. Agents sign payment intents with their own key; the relayer submits them, and the contract pays from the human’s vault only within the agent’s cap and the human’s shared daily cap.',
  },
  {
    q: 'What happens when the human hits the kill switch?',
    a: `RevokeAll bumps the human’s epoch in one transaction, which invalidates every agent at once. Gateways hear the contract event over the websocket and refuse all of them; on the devnet, from broadcast to all 50 agents refused took ${RUN_STATS.killAllRange.replace('–', ' to ')} s across ${RUN_STATS.runs} recorded runs.`,
  },
  {
    q: 'Can an MCP agent use it?',
    a: 'Yes. The Pentos MCP server gives any MCP client signed fetch, quota and pay tools. It has no tool that can register, revoke or raise limits, so a model can never widen its own permissions.',
  },
  {
    q: 'Is it live on the ME testnet?',
    a: 'Yes. The contract is deployed on the ME Hub testnet (mechain_400-1), the attestor and relayer are hosted, and TicketDrop on this site is registered and verified on-chain. The recorded runs come from a local devnet with ME Hub settings, three times with identical results; a testnet run needs two people with real ME IDs to bind and register agents.',
  },
];

export default function Home() {
  return (
    <div className="bg-surface">
      {/* ---------------- hero ---------------- */}
      <section className="bg-grid relative overflow-hidden">
        <div className="mx-auto max-w-6xl px-4 pt-16 text-center sm:px-6 sm:pt-24">
          <Eyebrow>
            <span className="mr-2 h-1.5 w-1.5 rounded-full bg-emerald-500" />
            MetaEarth HARBOR 2026 · AI &amp; Trust Infrastructure
          </Eyebrow>
          <h1 className="mx-auto mt-6 max-w-4xl text-[44px] leading-[1.02] font-semibold tracking-[-0.035em] text-ink sm:text-7xl">
            Every AI agent
            <br />
            answers to a human.
          </h1>
          <p className="mx-auto mt-6 max-w-2xl text-lg leading-relaxed text-muted">
            Pentos binds agents to the verified ME ID behind them. Services count quota, spending and blame per human, so
            one person with 50 agents gets one share, not fifty. One tap stops them all.
          </p>
          <div className="mt-9 flex flex-wrap justify-center gap-3">
            <Link href="/console" className="rounded-xl bg-brand px-5 py-3 text-[15px] font-medium text-white shadow-[0_8px_24px_-8px] shadow-brand/60 hover:bg-brand-600">
              Open the console
            </Link>
            <Link href="/live" className="rounded-xl border border-brand/40 bg-surface px-5 py-3 text-[15px] font-medium text-brand hover:border-brand">
              Watch it live
            </Link>
          </div>
          <ul className="mt-6 flex flex-wrap justify-center gap-x-6 gap-y-2 font-mono text-[11px] tracking-wider text-muted uppercase">
            <li>✓ One ME ID, one principal</li>
            <li>✓ On-chain kill switch</li>
            <li>✓ MCP ready</li>
          </ul>
        </div>

        <div className="relative mx-auto mt-16 max-w-6xl px-4 pb-0 sm:px-6">
          {/* colour bands behind the lower half of the product shot */}
          <div className="absolute inset-x-0 bottom-0 h-[45%]" aria-hidden>
            <div className="h-1/3 bg-amber-400" />
            <div className="h-1/3 bg-brand" />
            <div className="h-1/3 bg-emerald-500" />
          </div>
          <div className="relative pb-12">
            <HeroMock />
          </div>
        </div>
      </section>

      {/* ---------------- built on ---------------- */}
      <section className="border-y border-line bg-surface py-8">
        <div className="mx-auto max-w-6xl px-4 text-center sm:px-6">
          <p className="text-sm text-muted">Built on ME Network</p>
          <div className="mt-4 flex flex-wrap items-center justify-center gap-x-10 gap-y-3 font-medium text-ink-2">
            {['ME ID', 'ME Hub', 'CosmWasm', 'MEC vault', 'ME Pass', 'Model Context Protocol'].map((t) => (
              <span key={t} className="flex items-center gap-2 text-[15px]">
                <PentosMark className="h-4 w-4 text-faint" />
                {t}
              </span>
            ))}
          </div>
        </div>
      </section>

      {/* ---------------- the problem ---------------- */}
      <section className="bg-night text-white">
        <div className="mx-auto max-w-6xl px-4 py-24 text-center sm:px-6">
          <Eyebrow dark>The problem</Eyebrow>
          <h2 className="mx-auto mt-5 max-w-3xl text-3xl font-semibold tracking-tight sm:text-5xl sm:leading-[1.08]">
            One person, fifty agents.
            <br />
            Fifty shares of everything.
          </h2>
          <p className="mx-auto mt-5 max-w-2xl text-white/60">
            Agents are legitimate traffic. But drops, free tiers, faucets and votes limit per account or per key, and keys
            are free. Block agents and you punish everyone; ignore them and the biggest swarm wins.
          </p>

          <div className="relative mx-auto mt-14 max-w-3xl sm:h-80">
            <div className="absolute top-1/2 left-1/2 hidden aspect-square h-[115%] -translate-x-1/2 -translate-y-1/2 rounded-full border border-white/10 sm:block" aria-hidden />
            <div className="absolute top-1/2 left-1/2 hidden aspect-square h-[70%] -translate-x-1/2 -translate-y-1/2 rounded-full border border-white/5 sm:block" aria-hidden />
            <div className="flex flex-col items-center sm:absolute sm:top-1/2 sm:left-1/2 sm:-translate-x-1/2 sm:-translate-y-1/2">
              <span className="flex h-16 w-16 items-center justify-center rounded-full bg-brand shadow-[0_0_60px_-5px] shadow-brand">
                <PentosMark className="h-9 w-9 text-white" />
              </span>
              <span className="mt-3 text-sm font-medium">One human</span>
              <span className="font-mono text-[11px] text-white/40">50 keys, no owner on record</span>
            </div>
            <div className="mt-8 flex flex-wrap justify-center gap-2 sm:mt-0 sm:block">
              {incidents.map((x) => (
                <span key={x.t} className={`flex items-center gap-2 rounded-lg border border-white/10 bg-night-2 px-3 py-1.5 text-xs text-white/80 sm:absolute ${x.c}`}>
                  <span className="h-1.5 w-1.5 rounded-full bg-amber-400" />
                  {x.t}
                </span>
              ))}
            </div>
          </div>

          <div className="mt-14 grid gap-4 text-left md:grid-cols-3">
            {[
              { tag: 'Sybil by default', tc: 'bg-rose-500', t: 'Per-key limits reward the biggest swarm', b: 'In Mode A, one person’s 50 API keys bought all 20 tickets in about 0.3 s. Nobody else got one.', bar: 'bg-rose-500' },
              { tag: 'Runaway spend', tc: 'bg-amber-500', t: 'Fifty agents, fifty budgets', b: 'Per-agent caps add up. Without a cap per human, 50 small allowances become one large bill.', bar: 'bg-amber-400' },
              { tag: 'No off switch', tc: 'bg-brand', t: 'Stopping a swarm takes fifty calls', b: 'Revoking keys one service at a time is slow and incomplete. The human needs one switch that works everywhere.', bar: 'bg-brand' },
            ].map((c, i) => (
              <div key={c.tag} className="rounded-2xl border border-white/10 bg-night-2 p-6">
                <span className={`rounded-md px-2 py-0.5 text-[11px] font-medium text-white ${c.tc}`}>{c.tag}</span>
                <h3 className="mt-4 text-lg font-semibold">{c.t}</h3>
                <p className="mt-2 text-sm text-white/55">{c.b}</p>
                <div className="mt-6 flex h-10 items-end gap-[3px]">
                  {Array.from({ length: 28 }, (_, k) => (
                    <span
                      key={k}
                      className={`w-1 rounded-full ${k === 27 ? c.bar : 'bg-white/15'}`}
                      style={{ height: `${i === 2 ? 30 : Math.min(100, 8 + ((k * (i + 2)) % 23) * 2 + (k > 20 ? (k - 20) * 9 : 0))}%` }}
                    />
                  ))}
                </div>
              </div>
            ))}
          </div>
        </div>
      </section>

      {/* ---------------- how it works ---------------- */}
      <section id="how" className="bg-grid border-b border-line">
        <div className="mx-auto max-w-6xl px-4 py-24 text-center sm:px-6">
          <Eyebrow>How it works</Eyebrow>
          <h2 className="mx-auto mt-5 max-w-2xl text-3xl font-semibold tracking-tight text-ink sm:text-5xl sm:leading-[1.08]">
            From a verified human to a fleet with limits
          </h2>
          <p className="mx-auto mt-4 max-w-xl text-muted">
            Four steps. The rules live in one contract on ME Hub; any service enforces them with one middleware.{' '}
            <Link href="/docs#how-it-works" className="font-medium text-brand hover:underline">
              Read the docs
            </Link>
          </p>
          <div className="mt-12 grid gap-4 text-left sm:grid-cols-2 lg:grid-cols-4">
            {[
              { s: 'Step 1', t: 'Bind', h: '/docs#bind', b: 'Connect ME Pass. The attestor checks your ME ID and the contract binds one DID to one principal.' },
              { s: 'Step 2', t: 'Register', h: '/docs#register', b: 'Create up to 50 agent keys in one transaction, each with scopes, a daily cap and an expiry.' },
              { s: 'Step 3', t: 'Gate', h: '/docs#gate', b: 'Agents sign every request. The gateway finds their human and charges one shared quota, atomically.' },
              { s: 'Step 4', t: 'Revoke', h: '/docs#revoke', b: 'One RevokeAll invalidates every agent. Gateways hear it on-chain and refuse them within a second.' },
            ].map((x, i) => (
              <Link
                key={x.t}
                href={x.h}
                className={`group rounded-2xl border bg-surface p-6 transition hover:border-brand/50 hover:shadow-[0_10px_30px_-15px] hover:shadow-brand/40 ${i === 3 ? 'border-brand/50 shadow-[0_10px_30px_-15px] shadow-brand/40' : 'border-line'}`}
              >
                <span className="rounded-md bg-brand-soft px-2 py-0.5 text-xs font-medium text-brand">{x.s}</span>
                <h3 className="mt-10 text-lg font-semibold text-ink">{x.t}</h3>
                <p className="mt-1.5 text-sm leading-relaxed text-muted">{x.b}</p>
                <span className="mt-4 inline-flex items-center gap-1 text-sm font-medium text-brand">
                  Read more <span className="transition-transform group-hover:translate-x-0.5" aria-hidden>→</span>
                </span>
              </Link>
            ))}
          </div>
        </div>
      </section>

      {/* ---------------- platform bento ---------------- */}
      <section className="bg-surface">
        <div className="mx-auto max-w-6xl px-4 py-24 sm:px-6">
          <div className="text-center">
            <Eyebrow>Platform</Eyebrow>
            <h2 className="mx-auto mt-5 max-w-2xl text-3xl font-semibold tracking-tight text-ink sm:text-5xl sm:leading-[1.08]">
              Everything a service needs to trust agent traffic
            </h2>
          </div>
          <div className="mt-12 grid gap-4 md:grid-cols-3">
            <BentoCard
              className="md:col-span-2"
              tint="bg-gradient-to-br from-amber-50 to-orange-50/40"
              href="/docs#quota" title="Shared quota, per human"
              body="Two tickets per human means two, whether they send one agent or fifty. One Lua script checks and charges the human and the agent counters together, so 200 concurrent requests never oversell."
            >
              <div className="grid gap-2 font-mono text-[12px] sm:grid-cols-2">
                <div className="rounded-xl border border-line bg-surface p-3 shadow-sm">
                  <div className="text-faint">POST /tickets · agent 49</div>
                  <div className="mt-1 text-emerald-700">201 · remaining 1</div>
                </div>
                <div className="rounded-xl border border-line bg-surface p-3 shadow-sm">
                  <div className="text-faint">POST /tickets · agent 37</div>
                  <div className="mt-1 text-rose-600">429 · human_quota_exhausted</div>
                </div>
              </div>
            </BentoCard>
            <BentoCard tint="bg-gradient-to-br from-violet-50 to-brand-soft" href="/docs#kill-switch" title="One kill switch" body="RevokeAll moves the human’s epoch. Every agent, every service, one transaction.">
              <div className="rounded-xl border border-line bg-surface p-3 shadow-sm">
                <div className="flex justify-between font-mono text-[11px] text-muted">
                  <span>broadcast</span>
                  <span>50 / 50 refused</span>
                </div>
                <div className="relative mt-3 h-1.5 rounded-full bg-brand-soft">
                  <div className="absolute inset-y-0 left-0 w-[62%] rounded-full bg-brand" />
                  <div className="absolute top-1/2 left-[62%] h-4 w-4 -translate-x-1/2 -translate-y-1/2 rounded-full border-2 border-brand bg-surface" />
                </div>
                <div className="mt-2 text-right font-mono text-sm font-medium text-brand">{RUN_STATS.killAllRun1} s</div>
              </div>
            </BentoCard>
            <BentoCard tint="bg-gradient-to-br from-sky-50 to-white" href="/docs#payments" title="Spending cap, enforced on-chain" body="Agents pay from the human’s MEC vault. The contract holds one daily cap across all of them.">
              <div className="rounded-xl border border-line bg-surface p-3 shadow-sm">
                <div className="flex justify-between text-xs text-muted">
                  <span>Today</span>
                  <span className="font-mono text-ink">0.10 / 0.10 MEC</span>
                </div>
                <div className="mt-2 h-2 rounded-full bg-sky-100">
                  <div className="h-full w-full rounded-full bg-sky-500" />
                </div>
                <div className="mt-2 font-mono text-[11px] text-muted">50 pays → 10 land, 40 HumanCapExceeded</div>
              </div>
            </BentoCard>
            <BentoCard tint="bg-gradient-to-br from-emerald-50 to-white" href="/docs#receipts" title="Receipts you can check" body="Each epoch’s usage becomes a Merkle root on-chain. Anyone verifies their own line with a proof.">
              <div className="rounded-xl border border-line bg-surface p-3 font-mono text-[11px] shadow-sm">
                <div className="flex justify-between">
                  <span className="text-muted">epoch 2994480</span>
                  <span className="rounded-full bg-emerald-50 px-2 text-emerald-700 ring-1 ring-emerald-200">verified</span>
                </div>
                <div className="mt-2 text-ink-2">my units 2 · total 4 · humans 2</div>
              </div>
            </BentoCard>
            <BentoCard tint="bg-gradient-to-br from-rose-50 to-white" href="/docs#reputation" title="Reports and reputation" body="Out-of-scope calls are reported with evidence. Verified services lower the human’s score.">
              <div className="rounded-xl border border-line bg-surface p-3 shadow-sm">
                <div className="flex items-baseline justify-between">
                  <span className="text-xs text-muted">Reputation</span>
                  <span className="font-mono text-sm">
                    <span className="text-faint line-through">500</span> <span className="font-semibold text-rose-600">400</span>
                  </span>
                </div>
                <div className="mt-2 font-mono text-[11px] text-muted">3 × scope_denied → Report</div>
              </div>
            </BentoCard>
          </div>
          <div className="mt-4 grid gap-4 md:grid-cols-2">
            <BentoCard tint="bg-canvas" href="/docs#mcp" title="An MCP server for any agent" body="Claude and other MCP clients act under Pentos with signed fetch, quota and pay tools, and nothing that widens their own permissions.">
              <div className="flex flex-wrap gap-2 font-mono text-[12px]">
                {['pentos_whoami', 'pentos_discover', 'pentos_fetch', 'pentos_quota', 'pentos_pay'].map((t) => (
                  <span key={t} className="rounded-lg border border-line bg-surface px-2.5 py-1 text-ink-2 shadow-sm">
                    {t}
                  </span>
                ))}
              </div>
            </BentoCard>
            <BentoCard tint="bg-canvas" href="/docs#gateway" title="Drop-in gateway" body="Express, Fastify and Next.js middleware. The policy hash is checked against the chain at boot.">
              <pre className="overflow-x-auto rounded-xl border border-line bg-surface p-3 font-mono text-[12px] leading-relaxed text-ink-2 shadow-sm">
                <span className="text-brand">const</span> guard = <span className="text-brand">await</span> createPentosGuard(&#123; policy, chain &#125;);
                {'\n'}app.use(pentosExpress(guard));
              </pre>
            </BentoCard>
          </div>
        </div>
      </section>

      {/* ---------------- recorded runs ---------------- */}
      <section id="results" className="border-y border-line bg-canvas">
        <div className="mx-auto grid max-w-6xl items-center gap-12 px-4 py-24 sm:px-6 lg:grid-cols-2">
          <div>
            <Eyebrow>Recorded runs</Eyebrow>
            <h2 className="mt-5 text-3xl font-semibold tracking-tight text-ink sm:text-5xl sm:leading-[1.08]">
              Three runs.
              <br />
              Identical results.
            </h2>
            <p className="mt-4 max-w-md text-muted">
              The full demo ran three times in a row on a local CosmWasm devnet (wasmd with ME Hub settings), each with fresh humans and its own service. Every
              assertion passed and the outcomes matched exactly.
            </p>
            <ul className="mt-6 space-y-2 text-sm text-ink-2">
              <Check>Every scene and transaction hash is published</Check>
              <Check>Same-day reruns repeat: quotas reset, caps follow today&apos;s spend</Check>
              <Check>The MCP agent is refused at the human&apos;s limit too</Check>
            </ul>
            <div className="mt-8 flex flex-wrap gap-3">
              <Link href="/docs#run-records" className="rounded-xl bg-brand px-5 py-3 text-[15px] font-medium text-white hover:bg-brand-600">
                See the run records
              </Link>
              <Link href="/live" className="rounded-xl border border-brand/40 bg-surface px-5 py-3 text-[15px] font-medium text-brand hover:border-brand">
                Watch a replay
              </Link>
            </div>
          </div>
          <div className="rounded-3xl bg-gradient-to-br from-violet-500 via-fuchsia-400 to-amber-300 p-6 sm:p-10">
            <div className="rounded-2xl bg-surface p-5 shadow-xl">
              <div className="flex items-center justify-between">
                <span className="font-mono text-xs text-ink">run 1 · run 2 · run 3</span>
                <span className="rounded-md bg-emerald-50 px-2 py-0.5 font-mono text-[10px] font-medium text-emerald-700 ring-1 ring-emerald-200">IDENTICAL</span>
              </div>
              <table className="mt-4 w-full text-sm">
                <tbody>
                  {[
                    ['Mode A · 50 API keys', '20 / 20 sold', 'text-rose-600'],
                    ['Mode B · same human', '2 ok · 48 refused', 'text-emerald-700'],
                    ['Teammate (2nd human)', 'ok · ok', 'text-emerald-700'],
                    ['50 pays · 0.1 MEC cap', '10 land · 40 revert', 'text-emerald-700'],
                    ['Scrape ×3', 'rep 500 → 400', 'text-amber-700'],
                    ['Kill switch', `50/50 in ${RUN_STATS.killAllRange} s`, 'text-brand'],
                  ].map(([k, v, c]) => (
                    <tr key={k} className="border-t border-line first:border-0">
                      <td className="py-2.5 text-ink-2">{k}</td>
                      <td className={`py-2.5 text-right font-mono text-[13px] ${c}`}>{v}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      </section>

      {/* ---------------- faq ---------------- */}
      <section className="bg-surface">
        <div className="mx-auto max-w-3xl px-4 py-24 sm:px-6">
          <div className="text-center">
            <Eyebrow>FAQ</Eyebrow>
            <h2 className="mt-5 text-3xl font-semibold tracking-tight text-ink sm:text-4xl">Questions, answered</h2>
          </div>
          <div className="mt-10 divide-y divide-line border-y border-line">
            {faqs.map((f, i) => (
              <details key={f.q} className="group py-5" open={i === 0}>
                <summary className="flex cursor-pointer list-none items-center justify-between gap-4 font-medium text-ink">
                  {f.q}
                  <span className="text-xl text-faint transition-transform group-open:rotate-45">+</span>
                </summary>
                <p className="mt-3 text-sm leading-relaxed text-muted">{f.a}</p>
              </details>
            ))}
          </div>
        </div>
      </section>

      {/* ---------------- cta ---------------- */}
      <section className="bg-surface px-4 pb-24 sm:px-6">
        <div className="bg-grid-night relative mx-auto max-w-6xl overflow-hidden rounded-3xl bg-night px-6 py-20 text-center text-white">
          <div className="absolute -bottom-40 left-1/2 h-80 w-[44rem] -translate-x-1/2 rounded-full border border-white/10" aria-hidden />
          <h2 className="relative text-3xl font-semibold tracking-tight sm:text-5xl">Give every agent an owner.</h2>
          <p className="relative mx-auto mt-4 max-w-lg text-white/60">Bind your ME ID, register your agents, and keep one hand on the switch.</p>
          <div className="relative mt-8 flex flex-wrap justify-center gap-3">
            <Link href="/console" className="rounded-xl bg-brand px-5 py-3 text-[15px] font-medium text-white hover:bg-brand-600">
              Open the console
            </Link>
            <Link href="/docs" className="rounded-xl bg-white/10 px-5 py-3 text-[15px] font-medium text-white hover:bg-white/15">
              Read the docs
            </Link>
          </div>
        </div>
      </section>

      {/* ---------------- footer ---------------- */}
      <footer className="bg-[#1c1f2b] text-white">
        <div className="mx-auto max-w-6xl px-4 pt-16 sm:px-6">
          <div className="grid gap-8 text-sm sm:grid-cols-4">
            {[
              { h: 'Product', l: [['Overview', '/'], ['Console', '/console'], ['TicketDrop', '/ticketdrop'], ['Live', '/live']] },
              { h: 'Developers', l: [['Docs', '/docs'], ['Quickstart', '/docs#quickstart'], ['Error codes', '/docs#errors'], ['GitHub', REPO]] },
              { h: 'Protocol', l: [['Gateway', '/docs#gateway'], ['Agent SDK', '/docs#sdk'], ['MCP server', '/docs#mcp'], ['Contract', '/docs#contract']] },
              { h: 'Hackathon', l: [['MetaEarth HARBOR 2026', REPO], ['Submission', `${REPO}/blob/main/docs/SUBMISSION.md`]] },
            ].map((col) => (
              <div key={col.h}>
                <div className="font-medium text-[#a597ff]">{col.h}</div>
                <ul className="mt-3 space-y-2 text-white/70">
                  {col.l.map(([t, h = '']) => (
                    <li key={t}>
                      {h.startsWith('/') ? (
                        <Link href={h} className="hover:text-white">
                          {t}
                        </Link>
                      ) : (
                        <a href={h} className="hover:text-white">
                          {t}
                        </a>
                      )}
                    </li>
                  ))}
                </ul>
              </div>
            ))}
          </div>
          <div className="mt-16 flex items-center justify-center gap-4 sm:gap-6" aria-hidden>
            <PentosMark className="h-20 w-20 text-white sm:h-36 sm:w-36" />
            <span className="text-7xl font-semibold tracking-[-0.05em] sm:text-[160px] sm:leading-none">Pentos</span>
          </div>
          <div className="mt-10 flex flex-wrap justify-between gap-2 pb-8 text-xs text-white/50">
            <span>MIT licensed · built for MetaEarth HARBOR 2026</span>
            <span className="flex items-center gap-1.5">
              <span className="h-1.5 w-1.5 rounded-full bg-emerald-400" />
              Live on ME Hub testnet
            </span>
          </div>
        </div>
        <div aria-hidden>
          <div className="h-3 bg-emerald-500" />
          <div className="h-3 bg-brand" />
          <div className="h-3 bg-amber-400" />
        </div>
      </footer>
    </div>
  );
}
