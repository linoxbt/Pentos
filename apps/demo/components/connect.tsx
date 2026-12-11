'use client';
import type { ReactNode } from 'react';
import { useWallet } from '@/lib/wallet';
import { Card } from './ui';
import { WalletList } from './wallet';

export function ConnectPanel() {
  const w = useWallet();
  if (w.status === 'restoring') {
    return (
      <Card title="Wallet">
        <p className="flex items-center gap-2 text-sm text-muted" aria-live="polite">
          <span className="h-4 w-4 animate-spin rounded-full border-2 border-line-strong border-t-brand" aria-hidden />
          Reconnecting your wallet…
        </p>
      </Card>
    );
  }
  return (
    <Card title="Connect your wallet">
      <p className="mb-3 text-sm text-ink-2">
        The console acts for the ME ID in your wallet: it binds it, registers your agents, sets their allowance and can revoke them all.
      </p>
      <WalletList />
    </Card>
  );
}

/** Children render only with a connected wallet. */
export function RequireWallet({ children }: { children: ReactNode }) {
  const { address } = useWallet();
  if (!address) return <ConnectPanel />;
  return <>{children}</>;
}
