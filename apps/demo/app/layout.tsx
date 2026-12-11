import type { Metadata } from 'next';
import type { ReactNode } from 'react';
import { GeistSans } from 'geist/font/sans';
import { GeistMono } from 'geist/font/mono';
import { SiteNav } from '@/components/site-nav';
import { WalletRoot } from '@/components/wallet';
import './globals.css';

export const metadata: Metadata = {
  title: 'Pentos',
  description: '50 agents. 1 human. 1 shared quota.',
};

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="en" className={`${GeistSans.variable} ${GeistMono.variable}`}>
      <body className="antialiased">
        <WalletRoot>
          <SiteNav />
          {children}
        </WalletRoot>
      </body>
    </html>
  );
}
