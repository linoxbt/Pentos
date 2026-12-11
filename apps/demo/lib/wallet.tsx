'use client';
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import type { SigningCosmWasmClient } from '@cosmjs/cosmwasm-stargate';
import type { OfflineSigner } from '@cosmjs/proto-signing';
import { keplrChainInfo } from '@pentos/shared';
import { config } from './config';
import { signingClient } from './chain';
import { umecToMec } from './msgs';
import { detectProviders, keepAppFee, type DetectedProvider } from './providers';
import { WALLETS, friendlyWalletError, rememberWallet, rememberedWallet, walletMeta, type WalletId } from './wallets';

export type WalletKind = WalletId | 'dev';

/** idle: nothing connected. restoring: silently reconnecting a remembered wallet. */
export type WalletStatus = 'idle' | 'restoring' | 'connecting' | 'connected';

interface WalletState {
  address: string | null;
  kind: WalletKind | null;
  walletName: string | null;
  client: SigningCosmWasmClient | null;
  status: WalletStatus;
  /** true while a connect the user asked for is waiting on the wallet */
  connecting: boolean;
  /** which wallet a pending connect is for, so the picker can say "Approve in Keplr" */
  pending: WalletKind | null;
  error: string | null;
  providers: DetectedProvider[];
  /** MEC balance as a display string, null until loaded */
  balance: string | null;
  connect(p: DetectedProvider): Promise<void>;
  connectDev(mnemonic: string): Promise<void>;
  disconnect(): void;
  /** the wallet picker dialog */
  pickerOpen: boolean;
  openPicker(): void;
  closePicker(): void;
  /** bumps after every tx so screens refetch */
  revision: number;
  bump(): void;
}

const Ctx = createContext<WalletState | null>(null);

/** Providers can inject after load; look again for this long before giving up on a remembered wallet. */
const DETECT_WINDOW_MS = 2500;

async function fetchBalance(address: string): Promise<string | null> {
  if (!config.chain.rest) return null;
  const url = `${config.chain.rest.replace(/\/$/, '')}/cosmos/bank/v1beta1/balances/${address}/by_denom?denom=${encodeURIComponent(config.chain.denom)}`;
  const r = await fetch(url, { cache: 'no-store' });
  if (!r.ok) throw new Error(`balance ${r.status}`);
  const j = (await r.json()) as { balance?: { amount?: string } };
  return umecToMec(j.balance?.amount ?? '0', config.chain.decimals);
}

export function WalletProvider({ children }: { children: ReactNode }) {
  const [address, setAddress] = useState<string | null>(null);
  const [kind, setKind] = useState<WalletKind | null>(null);
  const [walletName, setWalletName] = useState<string | null>(null);
  const [client, setClient] = useState<SigningCosmWasmClient | null>(null);
  const [status, setStatus] = useState<WalletStatus>('idle');
  const [pending, setPending] = useState<WalletKind | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [providers, setProviders] = useState<DetectedProvider[]>([]);
  const [balance, setBalance] = useState<string | null>(null);
  const [pickerOpen, setPickerOpen] = useState(false);
  const [revision, setRevision] = useState(0);
  const last = useRef<DetectedProvider | null>(null);
  /** bumped on every connect/disconnect so a slow connect that lost the race cannot overwrite a newer state */
  const generation = useRef(0);

  const attach = useCallback(async (signer: OfflineSigner, k: WalletKind, name: string, gen: number) => {
    const [acct] = await signer.getAccounts();
    if (!acct) throw new Error('The wallet returned no account');
    if (!acct.address.startsWith(`${config.chain.prefix}1`)) throw new Error(`Expected a ${config.chain.prefix}1… address, got ${acct.address}`);
    const c = await signingClient(signer);
    if (gen !== generation.current) {
      c.disconnect();
      return false;
    }
    setClient((old) => {
      old?.disconnect();
      return c;
    });
    setAddress(acct.address);
    setKind(k);
    setWalletName(name);
    setStatus('connected');
    return true;
  }, []);

  const clear = useCallback(() => {
    setClient((old) => {
      old?.disconnect();
      return null;
    });
    setAddress(null);
    setKind(null);
    setWalletName(null);
    setBalance(null);
    setStatus('idle');
    last.current = null;
  }, []);

  /**
   * mode: 'user' (from the picker: show errors), 'restore' (silent reconnect of a remembered
   * wallet: never prompt-loop, forget it on failure), 'account' (the extension switched account).
   */
  const open = useCallback(
    async (p: DetectedProvider, mode: 'user' | 'restore' | 'account') => {
      const gen = ++generation.current;
      setStatus(mode === 'restore' ? 'restoring' : 'connecting');
      setPending(mode === 'user' ? p.id : null);
      setError(null);
      try {
        if (p.provider.experimentalSuggestChain) await p.provider.experimentalSuggestChain(keplrChainInfo(config.chain));
        keepAppFee(p.provider);
        await p.provider.enable(config.chain.chainId);
        if (gen !== generation.current) return;
        const ok = await attach(p.provider.getOfflineSigner(config.chain.chainId), p.id, p.name, gen);
        if (!ok) return;
        last.current = p;
        rememberWallet(p.id);
        if (mode === 'user') setPickerOpen(false);
      } catch (e) {
        if (gen !== generation.current) return;
        if (mode === 'restore') {
          // a remembered wallet that will not reconnect quietly: forget it, show the normal Connect button
          rememberWallet(null);
          clear();
        } else if (mode === 'account') {
          // never keep signing as the previous account
          clear();
          setError(`The ${p.name} account changed and could not be reconnected: ${friendlyWalletError(e, p.name)}`);
        } else {
          setStatus(address ? 'connected' : 'idle');
          setError(friendlyWalletError(e, p.name));
        }
      } finally {
        if (gen === generation.current) setPending(null);
      }
    },
    [attach, clear, address],
  );

  // Detect providers (some inject late) and silently restore a remembered wallet.
  useEffect(() => {
    const remembered = rememberedWallet();
    let restored = false;
    const started = Date.now();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const scan = () => {
      const found = detectProviders();
      setProviders(found);
      if (remembered && !restored) {
        const p = found.find((f) => f.id === remembered);
        if (p) {
          restored = true;
          void open(p, 'restore');
        } else if (Date.now() - started >= DETECT_WINDOW_MS) {
          restored = true; // the remembered wallet is gone from this browser; keep the choice for next time
        }
      }
      if (Date.now() - started < DETECT_WINDOW_MS) timer = setTimeout(scan, 400);
    };
    scan();
    if (remembered) setStatus('restoring');
    const settle = setTimeout(() => setStatus((s) => (s === 'restoring' && !restored ? 'idle' : s)), DETECT_WINDOW_MS + 100);
    return () => {
      clearTimeout(timer);
      clearTimeout(settle);
    };
    // run once on mount
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Follow account switches inside the connected extension.
  useEffect(() => {
    const events = [...new Set(WALLETS.map((w) => w.keystoreEvent).filter((e): e is string => !!e))];
    const onChange = (ev: Event) => {
      const p = last.current;
      if (!p) return;
      const evName = walletMeta(p.id)?.keystoreEvent;
      if (evName && ev.type !== evName) return;
      void open(p, 'account');
    };
    for (const e of events) window.addEventListener(e, onChange);
    return () => {
      for (const e of events) window.removeEventListener(e, onChange);
    };
  }, [open]);

  // Balance: on connect, after every tx, and every 30 s while visible.
  useEffect(() => {
    if (!address) return;
    let live = true;
    const load = () =>
      fetchBalance(address)
        .then((b) => live && setBalance(b))
        .catch(() => {
          /* keep the last known balance */
        });
    void load();
    const t = setInterval(() => {
      if (document.visibilityState === 'visible') void load();
    }, 30_000);
    return () => {
      live = false;
      clearInterval(t);
    };
  }, [address, revision]);

  const connect = useCallback((p: DetectedProvider) => open(p, 'user'), [open]);

  const connectDev = useCallback(
    async (mnemonic: string) => {
      if (!config.devSigner) {
        setError('The mnemonic signer is disabled');
        return;
      }
      const gen = ++generation.current;
      setStatus('connecting');
      setPending('dev');
      setError(null);
      try {
        const { DirectSecp256k1HdWallet } = await import('@cosmjs/proto-signing');
        const w = await DirectSecp256k1HdWallet.fromMnemonic(mnemonic.trim().replace(/\s+/g, ' '), { prefix: config.chain.prefix });
        if (await attach(w, 'dev', 'Devnet mnemonic', gen)) {
          last.current = null;
          rememberWallet(null); // a mnemonic is never remembered
          setPickerOpen(false);
        }
      } catch (e) {
        if (gen === generation.current) {
          setStatus(address ? 'connected' : 'idle');
          setError((e as Error).message);
        }
      } finally {
        if (gen === generation.current) setPending(null);
      }
    },
    [attach, address],
  );

  const disconnect = useCallback(() => {
    generation.current++;
    rememberWallet(null);
    setPending(null);
    setError(null);
    clear();
  }, [clear]);

  const openPicker = useCallback(() => {
    setError(null);
    setProviders(detectProviders());
    setPickerOpen(true);
  }, []);
  const closePicker = useCallback(() => setPickerOpen(false), []);
  const bump = useCallback(() => setRevision((r) => r + 1), []);

  const connecting = status === 'connecting';
  const value = useMemo<WalletState>(
    () => ({
      address,
      kind,
      walletName,
      client,
      status,
      connecting,
      pending,
      error,
      providers,
      balance,
      connect,
      connectDev,
      disconnect,
      pickerOpen,
      openPicker,
      closePicker,
      revision,
      bump,
    }),
    [address, kind, walletName, client, status, connecting, pending, error, providers, balance, connect, connectDev, disconnect, pickerOpen, openPicker, closePicker, revision, bump],
  );
  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}

export function useWallet(): WalletState {
  const v = useContext(Ctx);
  if (!v) throw new Error('useWallet outside WalletProvider');
  return v;
}
