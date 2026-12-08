import type { Metadata } from 'next';
import Link from 'next/link';
import './landing.css';

export const metadata: Metadata = {
  title: 'Pentos: 50 agents. 1 human. 1 shared quota.',
  description:
    'Pentos binds AI agents to the verified human who answers for them. One shared quota, one spending cap and one kill switch per human, on ME Hub.',
};

export default function Home() {
  return (
    <div className="landing">
      <div className="wrap">
        <header className="top">
          <b>Pentos</b>
          <nav>
            <a href="#how">How it works</a>
            <a href="#results">Results</a>
            <a href="#demo">Demo</a>
            <Link href="/console">Console</Link>
            <Link href="/ticketdrop">TicketDrop</Link>
            <a href="https://github.com/linoxbt/Pentos">GitHub</a>
          </nav>
        </header>

        <div className="hero">
          <div>
            <div className="eyebrow">MetaEarth Hackathon 2026 · HARBOR · AI &amp; Trust Infrastructure</div>
            <h1>50 agents.<br />1 human.<br /><em>1 shared quota.</em></h1>
            <p className="lede">Pentos binds every AI agent to the verified human who answers for it. Services that run the Pentos gateway count quotas, spending and accountability per human, so one person with 50 agents gets one share, not fifty. One on-chain kill switch stops them all.</p>
            <div className="cta">
              <Link className="btn primary" href="/console">Open the console</Link>
            <a className="btn" href="#results">See the recorded runs</a>
              <Link className="btn" href="/live">Watch /live</Link>
            </div>
          </div>
          <div>
            <div className="grid50" aria-label="50 agents of one human: 2 bought a ticket, 48 refused">
              <span></span><span></span><span></span><span></span><span></span><span></span><span></span><span></span><span></span><span></span>
              <span></span><span></span><span></span><span></span><span></span><span></span><span></span><span></span><span></span><span></span>
              <span></span><span></span><span></span><span></span><span></span><span></span><span></span><span></span><span></span><span></span>
              <span></span><span></span><span></span><span></span><span></span><span></span><span></span><span></span><span></span><span></span>
              <span></span><span></span><span></span><span></span><span></span><span></span><span></span><span></span><span className="ok"></span><span className="ok"></span>
            </div>
            <p>One human's 50 agents vs a limit of 2 per human: 2 served, 48 × <span className="r">human_quota_exhausted</span></p>
          </div>
        </div>

        <section>
          <h2>The problem</h2>
          <p className="sub">AI agents are legitimate traffic. But free tiers, limited drops, faucets and votes limit per account or per API key, so one person running 50 agents takes 50 shares of everything. Blocking agents punishes everyone; ignoring them rewards whoever runs the most.</p>
        </section>

        <section id="how">
          <h2>How it works</h2>
          <p className="sub">A CosmWasm contract on ME Hub holds the registry, the money and the rules. A gateway in front of any service enforces them per human.</p>
          <div className="cols3">
            <div className="card"><div className="n">01 · Bind</div><h3>One ME ID, one principal</h3><p>The human binds their address to their ME ID. The attestor signs, the contract verifies, and a DID can own only one principal.</p></div>
            <div className="card"><div className="n">02 · Register</div><h3>Agents with scopes and caps</h3><p>Up to 50 agent keys per transaction, each with scopes, a daily spending cap and an expiry. Keys are made in the browser; only public keys go on-chain.</p></div>
            <div className="card"><div className="n">03 · Gate</div><h3>A shared quota, atomically</h3><p>Every request is signed by the agent. The gateway resolves its human and charges one shared counter in a single Lua script, so 200 concurrent requests never oversell.</p></div>
            <div className="card"><div className="n">04 · Pay</div><h3>A shared spending cap</h3><p>Agents pay from the human's MEC vault through a relayer. The contract enforces one daily cap across all of that human's agents.</p></div>
            <div className="card"><div className="n">05 · Account</div><h3>Receipts and reputation</h3><p>Each epoch the gateway posts a Merkle root of usage; anyone can verify their own inclusion proof. Abuse reports lower the human's reputation.</p></div>
            <div className="card"><div className="n">06 · Kill</div><h3>One switch, every agent</h3><p>RevokeAll bumps the human's epoch. Gateways hear the event over the websocket and refuse every agent at once.</p></div>
          </div>
        </section>

        <section id="results">
          <h2>Results: the demo, end to end, three times</h2>
          <p className="sub">The full demo script ran three times in a row on a local ME Hub devnet (wasmd 0.43, wasmvm 1.4, prefix <span className="mono">me</span>), each run with fresh humans and its own service. Every assertion passed, and all three runs produced identical outcomes.</p>
          <div className="tablebox">
            <table>
              <thead><tr><th>Scene</th><th>Outcome (all 3 runs)</th></tr></thead>
              <tbody>
                <tr><td>Mode A: per-API-key limits, 50 keys × 2 tries</td><td className="big"><span className="r">20 of 20 tickets</span> swept by one person</td></tr>
                <tr><td>Mode B: Pentos, the same human's 50 agents</td><td className="big"><span className="g">2 ok</span> · <span className="r">48 human_quota_exhausted</span></td></tr>
                <tr><td>A teammate (a second human) in Mode B</td><td className="big"><span className="g">ok, ok</span>, then quota exhausted</td></tr>
                <tr><td>An MCP agent of the first human</td><td className="big"><span className="r">429 human_quota_exhausted</span></td></tr>
                <tr><td>50 concurrent payments of 0.01 MEC, cap 0.1 MEC</td><td className="big"><span className="g">10 land</span> · <span className="r">40 HumanCapExceeded</span></td></tr>
                <tr><td>An agent reads outside its scope 3 times</td><td className="big">auto report · reputation <span className="a">500 → 400</span></td></tr>
                <tr><td>Epoch receipt</td><td className="big">personal Merkle proof <span className="g">verifies</span> on-chain</td></tr>
                <tr><td>Kill switch: RevokeAll while all 50 agents probe</td><td className="big"><span className="g">50/50 refused in 0.52 to 0.78 s</span></td></tr>
              </tbody>
            </table>
          </div>
          <p className="sub" style={{ marginTop: 16 }}>Contract <span className="mono">me1nc5tatafv6eyq7llkr2gv50ff9e22mnf70qgjlv737ktmt4eswrq56km49</span> (code ID 2). Every transaction hash, for bind, register, pay, report, receipt and revoke_all in all three runs, is in the <a href="https://github.com/linoxbt/Pentos#run-records">README run records</a>.</p>
        </section>

        <section id="demo">
          <h2>TicketDrop, live</h2>
          <p className="sub">The demo service sells 20 tickets to "HARBOR Demo Night". <span className="mono">/live</span> is the big-screen view: sales counter, one cell per agent, on-chain feed and the kill-switch timer. These are screenshots from run 1.</p>
          <div className="shots">
            <figure><img src="/img/run1-1-mode-a.png" alt="Mode A: all 20 tickets sold to one person's API keys" loading="lazy" /><figcaption>Mode A: per-key limits. One person's 50 keys take all 20 tickets.</figcaption></figure>
            <figure><img src="/img/run1-2-mode-b.png" alt="Mode B: 2 agents green, 48 red" loading="lazy" /><figcaption>Mode B: Pentos. 2 green, 48 refused; the teammate still buys 2.</figcaption></figure>
            <figure><img src="/img/run1-3-pay.png" alt="Payments: 10 land, 40 revert" loading="lazy" /><figcaption>50 concurrent payments against a 0.1 MEC cap: exactly 10 land.</figcaption></figure>
            <figure><img src="/img/run1-4-kill.png" alt="Kill switch: all 50 agents refused in 0.78 s" loading="lazy" /><figcaption>One RevokeAll: all 50 agents refused 0.78 s after broadcast.</figcaption></figure>
          </div>

          <h2 style={{ marginTop: 48 }}>The console</h2>
          <p className="sub">The human's app, built for a phone in the ME Pass browser: bind, agents, allowance, usage with in-browser proof checks, and the kill switch.</p>
          <div className="phones">
            <figure><img src="/img/4-agents.png" alt="Agents screen" loading="lazy" /><figcaption>Agents: scopes, caps, expiry</figcaption></figure>
            <figure><img src="/img/6-usage.png" alt="Usage screen" loading="lazy" /><figcaption>Usage and reputation</figcaption></figure>
            <figure><img src="/img/8-kill-after.png" alt="Kill screen after RevokeAll" loading="lazy" /><figcaption>Kill switch, confirmed on-chain</figcaption></figure>
          </div>
        </section>

        <section>
          <h2>Try it</h2>
          <p className="notice">
            Status: everything above ran on a local ME Hub devnet. The ME testnet (<span className="mono">mechain_400-1</span>) deployment is
            pending its public RPC endpoints, so on this site TicketDrop&apos;s Mode A works and the console shows its screens, but chain
            actions wait for the testnet.
          </p>
          <div className="links" style={{ marginTop: 20 }}>
            <Link href="/console">
              <div className="card">
                <h3>Console →</h3>
                <p>Bind, agents, allowance, usage, kill switch</p>
              </div>
            </Link>
            <Link href="/ticketdrop">
              <div className="card">
                <h3>TicketDrop →</h3>
                <p>The demo service: 20 tickets, Mode A vs Mode B</p>
              </div>
            </Link>
            <Link href="/live">
              <div className="card">
                <h3>/live →</h3>
                <p>The split-screen view for the big screen</p>
              </div>
            </Link>
          </div>
          <p className="sub" style={{ marginTop: 20 }}>
            Source, docs and local run steps: <a href="https://github.com/linoxbt/Pentos">github.com/linoxbt/Pentos</a>
          </p>
        </section>

        <section>
          <h2>Built with ME</h2>
          <p className="sub">ME ID through the DID module (verified in-contract via attestor signatures) · the <span className="mono">pentos</span> CosmWasm contract on ME Hub · MEC vault and payments · contract events for real-time revocation · on-chain receipts and reports · an agent SDK and an MCP server so any MCP agent can act under Pentos.</p>
        </section>

        <footer>Pentos · MIT licensed · MetaEarth Hackathon 2026, HARBOR track</footer>
      </div>
    </div>
  );
}
