import { describe, expect, it } from 'vitest';
import { REMEMBER_KEY, WALLETS, friendlyWalletError, isMobileUa, rememberWallet, rememberedWallet, shortAddress, trimDecimals } from '@/lib/wallets';
import { detectProviders } from '@/lib/providers';

class MemStore {
  m = new Map<string, string>();
  getItem(k: string) {
    return this.m.get(k) ?? null;
  }
  setItem(k: string, v: string) {
    this.m.set(k, v);
  }
  removeItem(k: string) {
    this.m.delete(k);
  }
}

describe('remembered wallet', () => {
  it('stores only the wallet id, and forgets it on disconnect', () => {
    const s = new MemStore();
    rememberWallet('keplr', s);
    expect(s.m.get(REMEMBER_KEY)).toBe('keplr');
    expect(rememberedWallet(s)).toBe('keplr');
    rememberWallet(null, s);
    expect(rememberedWallet(s)).toBeNull();
  });
  it('ignores a stored value that is not a known wallet', () => {
    const s = new MemStore();
    s.setItem(REMEMBER_KEY, 'metamask');
    expect(rememberedWallet(s)).toBeNull();
    // someone who picked Leap before it shut down is simply asked to connect again
    s.setItem(REMEMBER_KEY, 'leap');
    expect(rememberedWallet(s)).toBeNull();
  });
  it('survives storage that throws (private mode)', () => {
    const bad = {
      getItem: () => {
        throw new Error('denied');
      },
      setItem: () => {
        throw new Error('denied');
      },
      removeItem: () => {
        throw new Error('denied');
      },
    };
    expect(() => rememberWallet('keplr', bad)).not.toThrow();
    expect(rememberedWallet(bad)).toBeNull();
  });
});

describe('wallet error wording', () => {
  it('a declined request says so plainly', () => {
    expect(friendlyWalletError(new Error('Request rejected'), 'Keplr')).toBe('You declined the request in Keplr. Try again when you are ready.');
    expect(friendlyWalletError(new Error('User denied the request'), 'Keplr')).toMatch(/^You declined the request in Keplr/);
  });
  it('locked wallets and unknown chains get an actionable sentence', () => {
    expect(friendlyWalletError(new Error('Keyring is locked'), 'Keplr')).toBe('Keplr is locked. Unlock it and try again.');
    expect(friendlyWalletError(new Error('There is no chain info for mechain_400-1'), 'ME Pass')).toMatch(/does not know the ME Hub testnet/);
  });
  it('a wrong address prefix is passed through unchanged', () => {
    const msg = 'Expected a me1… address, got cosmos1abc';
    expect(friendlyWalletError(new Error(msg), 'Keplr')).toBe(msg);
  });
  it('anything else keeps the original message, named after the wallet', () => {
    expect(friendlyWalletError(new Error('boom'), 'Keplr')).toBe('Keplr: boom');
    expect(friendlyWalletError(undefined, 'Keplr')).toBe('Keplr: Unknown error');
  });
});

describe('display helpers', () => {
  it('shortens addresses and trims balances', () => {
    expect(shortAddress('me1g0zwytrxqkkjx4p7c0zfkqu4r734kxp6sce6cl', 5, 4)).toBe('me1g0…e6cl');
    expect(shortAddress('me1short')).toBe('me1short');
    expect(trimDecimals('2.59989999')).toBe('2.5998');
    expect(trimDecimals('3.10000000')).toBe('3.1');
    expect(trimDecimals('0.00000000')).toBe('0');
    expect(trimDecimals('12')).toBe('12');
  });
  it('recognises phone browsers', () => {
    expect(isMobileUa('Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X)')).toBe(true);
    expect(isMobileUa('Mozilla/5.0 (Linux; Android 14; Pixel 8) Mobile')).toBe(true);
    expect(isMobileUa('Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0) Chrome/130')).toBe(false);
  });
});

describe('every wallet the picker lists can be detected', () => {
  const fake = () => ({ enable: async () => {}, getOfflineSigner: () => ({}) as never });
  it('ME Pass and Keplr ids match what detectProviders returns; Leap (shut down) is ignored', () => {
    const ids = detectProviders({ mepass: fake(), keplr: fake(), leap: fake(), navigator: { userAgent: 'Chrome' } } as never).map((p) => p.id);
    expect(ids).toEqual(['mepass', 'keplr']);
    expect(WALLETS.map((w) => w.id)).toEqual(['mepass', 'keplr']);
    for (const w of WALLETS) expect(w.logo).toMatch(/^\/wallets\/[a-z]+\.png$/);
  });
  it('opens a page inside Keplr Mobile with its documented universal link; ME Pass has none', () => {
    const page = 'https://pentos-linoxbt1.vercel.app/console/agents?x=1&y=2';
    const keplr = WALLETS.find((w) => w.id === 'keplr')!;
    const link = new URL(keplr.openInApp!(page));
    expect(link.origin + link.pathname).toBe('https://deeplink.keplr.app/web-browser');
    expect(link.searchParams.get('url')).toBe(page);
    expect(WALLETS.find((w) => w.id === 'mepass')!.openInApp).toBeUndefined();
  });
  it('Keplr injected inside the ME Pass browser is offered as ME Pass', () => {
    const [p] = detectProviders({ keplr: fake(), navigator: { userAgent: 'Mozilla/5.0 MEPass/1.2' } } as never);
    expect(p?.id).toBe('mepass');
  });
});
