import type { OfflineSigner } from '@cosmjs/proto-signing';
import { bridgeChannel, type BridgeWin } from './mepass-bridge';

/** The subset of the Keplr API Pentos uses; ME Pass exposes the same shape. */
export interface InjectedProvider {
  enable(chainId: string): Promise<void>;
  experimentalSuggestChain?(info: unknown): Promise<void>;
  getOfflineSigner(chainId: string): OfflineSigner;
  getKey?(chainId: string): Promise<{ bech32Address: string; name?: string }>;
  /** Keplr-style sign options; preferNoSetFee keeps the fee the app computed */
  defaultOptions?: { sign?: { preferNoSetFee?: boolean; preferNoSetMemo?: boolean } };
}

/**
 * Keep the app's fee. Keplr otherwise re-prices with its own gas price step, which can land
 * under ME Hub's flat 10000 umec floor and get the tx refused.
 */
export function keepAppFee(p: InjectedProvider): void {
  try {
    p.defaultOptions = { ...p.defaultOptions, sign: { ...p.defaultOptions?.sign, preferNoSetFee: true } };
  } catch {
    // a read-only provider object: the floor still applies when the wallet keeps our fee
  }
}

/** A Keplr-style extension or in-app injection. */
export interface InjectedDetected {
  via: 'injected';
  id: 'mepass' | 'keplr';
  name: string;
  provider: InjectedProvider;
}

/** The ME Pass app itself, reached through the ME Open Platform mini app bridge. */
export interface BridgeDetected {
  via: 'bridge';
  id: 'mepass';
  name: string;
  /** which container channel answered (flutter, webkit, ...) */
  channel: string;
}

export type DetectedProvider = InjectedDetected | BridgeDetected;

type Win = Record<string, unknown> & { navigator?: { userAgent?: string } };

const isProvider = (p: unknown): p is InjectedProvider =>
  !!p && typeof (p as InjectedProvider).enable === 'function' && typeof (p as InjectedProvider).getOfflineSigner === 'function';

/**
 * Inside the ME Pass app, a listed mini app reaches the app through the ME Open Platform
 * JSBridge (lib/mepass-bridge.ts); that is the documented route and wins. Otherwise we look for
 * an injected object (window.mepass / window.mePass / window.metaearth, undocumented), then a
 * Keplr-compatible window.keplr, marking it as ME Pass when the user agent says so.
 */
export function detectProviders(w: Win = (typeof window !== 'undefined' ? window : {}) as unknown as Win): DetectedProvider[] {
  const out: DetectedProvider[] = [];
  // inside the ME Pass app the mini app bridge is the documented way in: it comes first
  const channel = bridgeChannel(w as BridgeWin);
  if (channel) out.push({ via: 'bridge', id: 'mepass', name: 'ME Pass', channel });
  const ua = w.navigator?.userAgent ?? '';
  const inMePass = /ME ?Pass|MetaEarth/i.test(ua);
  for (const k of ['mepass', 'mePass', 'metaearth']) {
    const p = w[k];
    if (isProvider(p)) {
      if (!channel) out.push({ via: 'injected', id: 'mepass', name: 'ME Pass', provider: p });
      break;
    }
  }
  if (isProvider(w.keplr) && !out.some((o) => o.via === 'injected' && o.provider === w.keplr)) {
    const asMePass = inMePass && !out.some((o) => o.id === 'mepass');
    // inside ME Pass with the bridge present, a window.keplr is not a second ME Pass
    if (!(inMePass && channel)) out.push({ via: 'injected', id: asMePass ? 'mepass' : 'keplr', name: asMePass ? 'ME Pass' : 'Keplr', provider: w.keplr });
  }
  return out;
}
