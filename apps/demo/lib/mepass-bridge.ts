/**
 * ME Pass mini app bridge (ME Open Platform "Unified JSBridge").
 *
 * Inside the ME Pass app, a listed mini app talks to the app through an injected channel:
 *   page -> app: one of the channels in CHANNELS, with a JSON string {method, params:{method, methodId, ...}}
 *   app -> page: window.MeConnect({method, params:{methodId, result, ...}})
 *
 * The app must echo methodId unchanged, so each call is matched to its own reply. The app may
 * never answer (capability not enabled for this mini app, user closed the sheet), so every call
 * has a timeout. Signing is never retried: a retry could ask the user to confirm twice.
 *
 * Pure: everything takes the window-like object, so tests drive it with a fake container.
 */

export type BridgeWin = Record<string, unknown> & {
  MeConnect?: (message: unknown) => void;
  location?: { pathname?: string };
};

type PostFn = (payload: string) => unknown;

interface Channel {
  name: string;
  find(w: BridgeWin): PostFn | null;
}

const fn = (o: unknown, k: string): ((...a: unknown[]) => unknown) | null => {
  const f = o && typeof o === 'object' ? (o as Record<string, unknown>)[k] : undefined;
  return typeof f === 'function' ? (f as (...a: unknown[]) => unknown).bind(o) : null;
};

/** Channel order from the ME docs: Flutter WebView first, then WKWebView, then Android's injected objects. */
const CHANNELS: readonly Channel[] = [
  {
    name: 'flutter',
    find: (w) => {
      const call = fn(w.flutter_inappwebview, 'callHandler');
      return call ? (payload) => call('jsToApp', payload) : null;
    },
  },
  {
    name: 'webkit',
    find: (w) => {
      const handlers = (w.webkit as { messageHandlers?: Record<string, unknown> } | undefined)?.messageHandlers;
      const post = fn(handlers?.jsToApp, 'postMessage');
      return post ? (payload) => post(payload) : null;
    },
  },
  ...['jsToApp', 'JSBright', 'MyKotlinObject'].map(
    (k): Channel => ({
      name: k,
      find: (w) => {
        const post = fn(w[k], 'postMessage');
        return post ? (payload) => post(payload) : null;
      },
    }),
  ),
];

/** Which container channel this page can use, or null outside the ME Pass app. */
export function bridgeChannel(w: BridgeWin): string | null {
  for (const c of CHANNELS) if (c.find(w)) return c.name;
  return null;
}

export const inMePassApp = (w: BridgeWin): boolean => bridgeChannel(w) !== null;

/** Why a bridge call failed, so the UI can say something more useful than "error". */
export type BridgeErrorKind = 'unsupported' | 'timeout' | 'cancelled' | 'failed';

export class BridgeError extends Error {
  constructor(
    readonly kind: BridgeErrorKind,
    message: string,
    readonly code?: string | number,
  ) {
    super(message);
    this.name = 'BridgeError';
  }
}

export interface BridgeReply {
  methodId?: string;
  result?: boolean;
  code?: string | number;
  message?: string;
  data?: Record<string, unknown>;
  [k: string]: unknown;
}

/** General calls: the ME docs suggest 3-5 s. Signing waits for a person, so it gets much longer. */
export const TIMEOUT_MS = 5_000;
export const SIGN_TIMEOUT_MS = 180_000;

const CANCEL = /cancel|reject|denied|declin|user ?clos|abort/i;

export interface MePassBridge {
  readonly channel: string;
  call(method: string, params?: Record<string, unknown>, timeoutMs?: number): Promise<BridgeReply>;
  /** stop listening; pending calls fail */
  close(): void;
}

let counter = 0;

/** routePath + timestamp, as the ME docs ask, plus a counter so two calls in one millisecond differ. */
export function newMethodId(path: string, now: Date = new Date()): string {
  const p = (n: number, l = 2) => String(n).padStart(l, '0');
  const ts = `${now.getFullYear()}${p(now.getMonth() + 1)}${p(now.getDate())}${p(now.getHours())}${p(now.getMinutes())}${p(now.getSeconds())}${p(now.getMilliseconds(), 3)}`;
  counter = (counter + 1) % 1000;
  return `${path || '/'}${ts}${p(counter, 3)}`;
}

/**
 * Open the bridge. Throws BridgeError('unsupported') outside the ME Pass app.
 * Installs window.MeConnect, keeping any handler that was already there.
 */
export function openBridge(w: BridgeWin): MePassBridge {
  const channel = CHANNELS.find((c) => c.find(w));
  const post = channel?.find(w);
  if (!channel || !post) throw new BridgeError('unsupported', 'Not running inside the ME Pass app');

  const pending = new Map<string, { method: string; resolve(r: BridgeReply): void; reject(e: Error): void; timer: ReturnType<typeof setTimeout> }>();
  const previous = w.MeConnect;

  const settle = (id: string, reply: BridgeReply) => {
    const p = pending.get(id);
    if (!p) return;
    pending.delete(id);
    clearTimeout(p.timer);
    p.resolve(reply);
  };

  const onMessage = (raw: unknown) => {
    let message = raw;
    if (typeof message === 'string') {
      try {
        message = JSON.parse(message);
      } catch {
        return;
      }
    }
    const m = message as { method?: unknown; params?: unknown } | null;
    if (m && typeof m.method === 'string') {
      const params = (m.params && typeof m.params === 'object' ? m.params : {}) as BridgeReply;
      if (params.methodId !== undefined) {
        // the app echoes methodId: a reply for some other call (or a stale one) is ignored
        const p = pending.get(String(params.methodId));
        if (p && p.method === m.method) settle(String(params.methodId), params);
      } else {
        // no methodId in the reply: only safe to match when exactly one call of that method is waiting
        const waiting = [...pending.entries()].filter(([, p]) => p.method === m.method);
        if (waiting.length === 1) settle(waiting[0]![0], params);
      }
    }
    if (typeof previous === 'function') {
      try {
        previous(raw);
      } catch {
        // another listener's failure is not ours
      }
    }
  };
  w.MeConnect = onMessage;

  return {
    channel: channel.name,
    call(method, params = {}, timeoutMs = TIMEOUT_MS) {
      const methodId = newMethodId(w.location?.pathname ?? '/');
      const payload = JSON.stringify({ method, params: { ...params, method, methodId } });
      return new Promise<BridgeReply>((resolve, reject) => {
        const timer = setTimeout(() => {
          pending.delete(methodId);
          reject(new BridgeError('timeout', `ME Pass did not answer ${method} in ${Math.round(timeoutMs / 1000)} s`));
        }, timeoutMs);
        pending.set(methodId, { method, resolve, reject, timer });
        try {
          const r = post(payload);
          // flutter's callHandler returns a promise; a rejection there means the channel failed
          if (r && typeof (r as Promise<unknown>).then === 'function') {
            (r as Promise<unknown>).then(undefined, (e: unknown) => {
              if (!pending.has(methodId)) return;
              pending.delete(methodId);
              clearTimeout(timer);
              reject(new BridgeError('failed', `ME Pass could not take ${method}: ${(e as Error)?.message ?? String(e)}`));
            });
          }
        } catch (e) {
          pending.delete(methodId);
          clearTimeout(timer);
          reject(new BridgeError('failed', `ME Pass could not take ${method}: ${(e as Error)?.message ?? String(e)}`));
        }
      });
    },
    close() {
      for (const [, p] of pending) {
        clearTimeout(p.timer);
        p.reject(new BridgeError('cancelled', 'Disconnected'));
      }
      pending.clear();
      if (w.MeConnect === onMessage) w.MeConnect = previous;
    },
  };
}

/** A reply's fields can sit at the top level or under data, depending on the app version. */
const field = (r: BridgeReply, k: string): unknown => (r[k] !== undefined ? r[k] : r.data?.[k]);

function failure(r: BridgeReply, what: string): BridgeError {
  const msg = typeof r.message === 'string' && r.message ? r.message : `ME Pass refused ${what}`;
  return new BridgeError(CANCEL.test(msg) || CANCEL.test(String(r.code ?? '')) ? 'cancelled' : 'failed', msg, r.code);
}

export interface MePassUser {
  address: string;
  /** e.g. ADVANCED_AUTH once KYC is done */
  authStatus?: string;
  platform?: string;
  lang?: string;
}

export async function getUserInfo(b: MePassBridge, prefix: string): Promise<MePassUser> {
  const r = await b.call('getUserInfo');
  if (r.result === false) throw failure(r, 'to share your account');
  const address = field(r, 'address');
  if (typeof address !== 'string' || !address) throw new BridgeError('failed', 'ME Pass returned no address. Are you logged in to ME Pass?');
  if (!address.startsWith(`${prefix}1`)) throw new BridgeError('failed', `Expected a ${prefix}1… address from ME Pass, got ${address}`);
  const s = (k: string) => (typeof field(r, k) === 'string' ? (field(r, k) as string) : undefined);
  // the token is a session credential: deliberately not kept
  return { address, authStatus: s('authStatus'), platform: s('way'), lang: s('langH5') };
}

export interface ExecuteRequest {
  contract: string;
  msg: Record<string, unknown>;
  /** smallest units (umec), never display amounts */
  funds?: Array<{ denom: string; amount: string }>;
}

export interface SignOutcome {
  /** the tx hash when ME Pass returned one we can recognise */
  txHash: string | null;
  /** whatever ME Pass returned as txnData, for the record */
  txnData?: string;
}

const HASH = /^[0-9A-Fa-f]{64}$/;

/** Pull a tx hash out of txnData: a bare hash, or JSON carrying txhash / transactionHash / hash. */
export function hashFromTxnData(txnData: unknown): string | null {
  if (typeof txnData === 'string') {
    const t = txnData.trim().replace(/^0x/i, '');
    if (HASH.test(t)) return t.toUpperCase();
    try {
      return hashFromTxnData(JSON.parse(txnData));
    } catch {
      return null;
    }
  }
  if (txnData && typeof txnData === 'object') {
    const o = txnData as Record<string, unknown>;
    for (const k of ['txhash', 'txHash', 'transactionHash', 'hash']) {
      const h = hashFromTxnData(o[k]);
      if (h) return h;
    }
    const nested = o.tx_response ?? o.data;
    if (nested) return hashFromTxnData(nested);
  }
  return null;
}

/** Ask ME Pass to sign and broadcast one MsgExecuteContract. Never retried. */
export async function sendAuthSign(b: MePassBridge, req: ExecuteRequest, timeoutMs = SIGN_TIMEOUT_MS): Promise<SignOutcome> {
  const params: Record<string, unknown> = { type: 'MsgExecuteContract', contract: req.contract, msg: req.msg };
  if (req.funds?.length) params.funds = req.funds;
  const r = await b.call('sendAuthSign', params, timeoutMs);
  const verdict = field(r, 'authSignResult');
  const ok = verdict === 'SUCCESS' || (verdict === undefined && r.result === true);
  if (!ok) throw failure(r, 'to sign');
  const txnData = field(r, 'txnData');
  return { txHash: hashFromTxnData(txnData), txnData: typeof txnData === 'string' ? txnData : txnData ? JSON.stringify(txnData) : undefined };
}

/** Plain words for the UI. */
export function explainBridgeError(e: unknown): string {
  if (e instanceof BridgeError) {
    if (e.kind === 'cancelled') return 'You declined in ME Pass';
    if (e.kind === 'unsupported') return 'Open this page inside the ME Pass app to sign with ME Pass';
    if (e.kind === 'timeout')
      return `${e.message}. If no signing sheet appeared, signing may not be enabled yet for this mini app on the ME Open Platform.`;
    return e.message;
  }
  return (e as Error)?.message ?? String(e);
}
