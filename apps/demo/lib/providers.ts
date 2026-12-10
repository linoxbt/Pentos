import type { OfflineSigner } from '@cosmjs/proto-signing';

/** The subset of the Keplr API Pentos uses; ME Pass and Leap expose the same shape. */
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

export interface DetectedProvider {
  id: 'mepass' | 'keplr' | 'leap';
  name: string;
  provider: InjectedProvider;
}

type Win = Record<string, unknown> & { navigator?: { userAgent?: string } };

const isProvider = (p: unknown): p is InjectedProvider =>
  !!p && typeof (p as InjectedProvider).enable === 'function' && typeof (p as InjectedProvider).getOfflineSigner === 'function';

/**
 * [CONFIRM spec 7.1] ME Pass in-app browser injection is undocumented. We look for
 * a dedicated object first (window.mepass / window.mePass / window.metaearth), then a
 * Keplr-compatible window.keplr, marking it as ME Pass when the user agent says so.
 */
export function detectProviders(w: Win = (typeof window !== 'undefined' ? window : {}) as unknown as Win): DetectedProvider[] {
  const out: DetectedProvider[] = [];
  const ua = w.navigator?.userAgent ?? '';
  const inMePass = /ME ?Pass|MetaEarth/i.test(ua);
  for (const k of ['mepass', 'mePass', 'metaearth']) {
    const p = w[k];
    if (isProvider(p)) {
      out.push({ id: 'mepass', name: 'ME Pass', provider: p });
      break;
    }
  }
  if (isProvider(w.keplr) && !out.some((o) => o.provider === w.keplr)) {
    out.push({ id: inMePass ? 'mepass' : 'keplr', name: inMePass ? 'ME Pass' : 'Keplr', provider: w.keplr });
  }
  if (isProvider(w.leap)) out.push({ id: 'leap', name: 'Leap', provider: w.leap });
  return out;
}
