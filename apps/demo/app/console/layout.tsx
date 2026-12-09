import type { Metadata, Viewport } from 'next';
import type { ReactNode } from 'react';
import { Shell } from '@/components/shell';
import { WalletProvider } from '@/lib/wallet';

export const metadata: Metadata = {
  title: 'Console · Pentos',
  description: 'One ME ID, many agents: bind, delegate, cap, revoke.',
};

export const viewport: Viewport = {
  width: 'device-width',
  initialScale: 1,
  themeColor: '#0a0a0a',
};

export default function ConsoleLayout({ children }: { children: ReactNode }) {
  return (
    <WalletProvider>
      <Shell>{children}</Shell>
    </WalletProvider>
  );
}
