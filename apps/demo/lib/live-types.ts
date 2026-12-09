/** Shapes shared by the server (/api/live) and the browser (/live, /ticketdrop, replay). No runtime imports. */

export type Mode = 'A' | 'B';

export interface FeedItem {
  kind: 'pay' | 'revert' | 'revoke_all' | 'report' | 'receipt' | 'bind' | 'register' | 'note';
  text: string;
  tx?: string;
  at: number;
}

export interface LiveCell {
  /** "key:<api key>" (Mode A) or the agent pubkey (Mode B) */
  who: string;
  ok: boolean;
  /** ok | active | sold_out | key_limit | a Pentos error code */
  reason: string;
  /** server time (ms) of the latest attempt */
  at: number;
}

export interface LiveKill {
  owner?: string;
  /** did_hash prefix (8 hex) of the human whose agents are timed */
  principal?: string;
  tx?: string;
  /** what started the timer */
  source: 'swarm' | 'chain_event' | 'first_refusal';
  /** ms from the start to now (or to the last refusal), computed on the server: no clock comparison in the browser */
  elapsedMs: number;
  firstMs?: number;
  allMs?: number;
  /** agents of this human refused so far / on the grid */
  refused: number;
  agents: number;
  done: boolean;
}

export interface LiveSnapshot {
  event: { id: string; name: string; total: number };
  mode: Mode;
  sold: number;
  remaining: number;
  resetAt: number;
  cells: Array<LiveCell | null>;
  counts: Record<string, number>;
  feed: FeedItem[];
  kill: LiveKill | null;
  explorerTx: string;
  serviceId: string;
  /** false when PENTOS_RPC / PENTOS_CONTRACT are unset: Mode B, reports and receipts are unavailable */
  chain: boolean;
  /** false when this deployment has no shared store (purchases answer 503 demo_not_configured) */
  configured: boolean;
  /** true while a run is in progress: the browser polls fast only then */
  active: boolean;
}
