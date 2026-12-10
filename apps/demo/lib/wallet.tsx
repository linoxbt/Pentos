'use client';
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import type { SigningCosmWasmClient } from '@cosmjs/cosmwasm-stargate';
import type { OfflineSigner } from '@cosmjs/proto-signing';
import { keplrChainInfo } from '@pentos/shared';
import { config } from './config';
import { signingClient } from './chain';
import { detectProviders, keepAppFee, type DetectedProvider } from './providers';

export type WalletKind = 'mepass' | 'keplr' | 'leap' | 'dev';

interface WalletState {
  address: string | null;
  kind: WalletKind | null;
  walletName: string | null;
  client: SigningCosmWasmClient | null;
  connecting: boolean;
  error: string | null;
  providers: DetectedProvider[];
  connect(p: DetectedProvider): Promise<void>;
  connectDev(mnemonic: string): Promise<void>;
  disconnect(): void;
  /** bumps after every tx so screens refetch */
  revision: number;
  bump(): void;
}

const Ctx = createContext<WalletState | null>(null);

export function WalletProvider({ children }: { children: ReactNode }) {
  const [address, setAddress] = useState<string | null>(null);
  const [kind, setKind] = useState<WalletKind | null>(null);
  const [walletName, setWalletName] = useState<string | null>(null);
  const [client, setClient] = useState<SigningCosmWasmClient | null>(null);
  const [connecting, setConnecting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [providers, setProviders] = useState<DetectedProvider[]>([]);
  const [revision, setRevision] = useState(0);
  const last = useRef<DetectedProvider | null>(null);

  useEffect(() => {
    // providers inject after load in some wallets
    const find = () => setProviders(detectProviders());
    find();
    const t = setTimeout(find, 600);
    window.addEventListener('keplr_keystorechange', onKeystoreChange);
    return () => {
      clearTimeout(t);
      window.removeEventListener('keplr_keystorechange', onKeystoreChange);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const attach = useCallback(async (signer: OfflineSigner, k: WalletKind, name: string) => {
    const [acct] = await signer.getAccounts();
    if (!acct) throw new Error('The wallet returned no account');
    if (!acct.address.startsWith(`${config.chain.prefix}1`)) throw new Error(`Expected a ${config.chain.prefix}1… address, got ${acct.address}`);
    const c = await signingClient(signer);
    setClient((old) => {
      old?.disconnect();
      return c;
    });
    setAddress(acct.address);
    setKind(k);
    setWalletName(name);
  }, []);

  const clear = useCallback(() => {
    setClient((old) => {
      old?.disconnect();
      return null;
    });
    setAddress(null);
    setKind(null);
    setWalletName(null);
  }, []);

  const open = useCallback(
    async (p: DetectedProvider, reconnect: boolean) => {
      setConnecting(true);
      setError(null);
      try {
        if (p.provider.experimentalSuggestChain) await p.provider.experimentalSuggestChain(keplrChainInfo(config.chain));
        keepAppFee(p.provider);
        await p.provider.enable(config.chain.chainId);
        last.current = p;
        await attach(p.provider.getOfflineSigner(config.chain.chainId), p.id, p.name);
      } catch (e) {
        if (reconnect) {
          // the wallet switched accounts: never keep signing as the old address
          clear();
          last.current = null;
          setError(`The wallet account changed and could not be reconnected: ${(e as Error).message}`);
        } else setError((e as Error).message);
      } finally {
        setConnecting(false);
      }
    },
    [attach, clear],
  );

  const connect = useCallback((p: DetectedProvider) => open(p, false), [open]);

  function onKeystoreChange() {
    if (last.current) void open(last.current, true);
  }

  const connectDev = useCallback(
    async (mnemonic: string) => {
      if (!config.devSigner) {
        setError('The mnemonic signer is disabled');
        return;
      }
      setConnecting(true);
      setError(null);
      try {
        const { DirectSecp256k1HdWallet } = await import('@cosmjs/proto-signing');
        const w = await DirectSecp256k1HdWallet.fromMnemonic(mnemonic.trim().replace(/\s+/g, ' '), { prefix: config.chain.prefix });
        await attach(w, 'dev', 'Devnet mnemonic');
      } catch (e) {
        setError((e as Error).message);
      } finally {
        setConnecting(false);
      }
    },
    [attach],
  );

  const disconnect = useCallback(() => {
    client?.disconnect();
    setClient(null);
    setAddress(null);
    setKind(null);
    setWalletName(null);
    last.current = null;
  }, [client]);

  const bump = useCallback(() => setRevision((r) => r + 1), []);

  const value = useMemo<WalletState>(
    () => ({ address, kind, walletName, client, connecting, error, providers, connect, connectDev, disconnect, revision, bump }),
    [address, kind, walletName, client, connecting, error, providers, connect, connectDev, disconnect, revision, bump],
  );
  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}

export function useWallet(): WalletState {
  const v = useContext(Ctx);
  if (!v) throw new Error('useWallet outside WalletProvider');
  return v;
}
