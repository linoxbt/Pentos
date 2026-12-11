/** Pure wallet helpers: metadata, error wording, the remembered-wallet key. No React, no window access unless passed in. */

export type WalletId = 'mepass' | 'keplr' | 'leap';

export interface WalletMeta {
  id: WalletId;
  name: string;
  /** one line under the name in the picker */
  blurb: string;
  /** where to get it; ME Pass has no public download link we can rely on, so it explains instead */
  installUrl?: string;
  /** how to get it when it is not detected */
  installHint: string;
  /** the same, for a phone, where extensions do not exist */
  mobileHint: string;
  /** badge colours for the initial mark (not a logo) */
  mark: { bg: string; fg: string; letter: string };
  /** window event fired when the user switches account in the extension */
  keystoreEvent?: string;
}

export const WALLETS: readonly WalletMeta[] = [
  {
    id: 'mepass',
    name: 'ME Pass',
    blurb: 'The ME Network wallet that holds your ME ID',
    installHint: 'Open this page in the browser inside the ME Pass app.',
    mobileHint: 'Open this page in the browser inside the ME Pass app.',
    mark: { bg: '#6447f5', fg: '#ffffff', letter: 'M' },
    keystoreEvent: 'keplr_keystorechange',
  },
  {
    id: 'keplr',
    name: 'Keplr',
    blurb: 'Cosmos wallet, extension and app',
    installUrl: 'https://www.keplr.app/get',
    installHint: 'Install the Keplr extension, then import your ME Pass recovery phrase.',
    mobileHint: 'Or open this page in the browser inside Keplr Mobile.',
    mark: { bg: '#2c3d9e', fg: '#ffffff', letter: 'K' },
    keystoreEvent: 'keplr_keystorechange',
  },
  {
    id: 'leap',
    name: 'Leap',
    blurb: 'Cosmos wallet extension',
    installUrl: 'https://www.leapwallet.io/download',
    installHint: 'Install the Leap extension, then import your ME Pass recovery phrase.',
    mobileHint: 'Or open this page in the browser inside the Leap app.',
    mark: { bg: '#29a874', fg: '#ffffff', letter: 'L' },
    keystoreEvent: 'leap_keystorechange',
  },
];

export const walletMeta = (id: string): WalletMeta | undefined => WALLETS.find((w) => w.id === id);

/** Turn wallet and chain errors into a sentence a person can act on. */
export function friendlyWalletError(e: unknown, walletName: string): string {
  const raw = (e instanceof Error ? e.message : typeof e === 'string' ? e : '') || 'Unknown error';
  const m = raw.toLowerCase();
  if (/reject|denied|declined|cancel/.test(m)) return `You declined the request in ${walletName}. Try again when you are ready.`;
  if (/no (chain|modular chain) info|there is no chain info|chain not supported|unknown chain/.test(m))
    return `${walletName} does not know the ME Hub testnet yet and did not accept it. Update ${walletName} and try again.`;
  if (/key ?ring is locked|locked|unlock/.test(m)) return `${walletName} is locked. Unlock it and try again.`;
  if (/no account|returned no account|key doesn't exist|not exist/.test(m)) return `${walletName} has no account. Create or import one, then try again.`;
  if (/expected a .*1… address/.test(m)) return raw;
  if (/failed to fetch|network|timeout|timed out/.test(m)) return `Could not reach the ME Hub testnet. Check your connection and try again.`;
  return `${walletName}: ${raw}`;
}

/** localStorage key for the wallet to reconnect silently on the next visit. Only the wallet id is stored. */
export const REMEMBER_KEY = 'pentos.wallet';

type Store = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;
const store = (): Store | null => {
  try {
    return typeof window !== 'undefined' ? window.localStorage : null;
  } catch {
    return null; // private mode / disabled storage
  }
};

export function rememberWallet(id: WalletId | null, s: Store | null = store()): void {
  try {
    if (id) s?.setItem(REMEMBER_KEY, id);
    else s?.removeItem(REMEMBER_KEY);
  } catch {
    /* storage full or blocked: reconnect just won't happen */
  }
}

export function rememberedWallet(s: Store | null = store()): WalletId | null {
  try {
    const v = s?.getItem(REMEMBER_KEY);
    return v && walletMeta(v) ? (v as WalletId) : null;
  } catch {
    return null;
  }
}

/** A phone or tablet browser, where extensions are not available and an in-app wallet browser is the way in. */
export const isMobileUa = (ua: string): boolean => /Android|iPhone|iPad|iPod|Mobile/i.test(ua);

/** me1abcd…wxyz */
export function shortAddress(addr: string, head = 6, tail = 4): string {
  return addr.length <= head + tail + 1 ? addr : `${addr.slice(0, head)}…${addr.slice(-tail)}`;
}

/** Trim a decimal string for display: at most `places` decimals, no trailing zeros. */
export function trimDecimals(v: string, places = 4): string {
  const [i = '', f = ''] = v.split('.');
  const t = f.slice(0, places).replace(/0+$/, '');
  return t ? `${i}.${t}` : i;
}
