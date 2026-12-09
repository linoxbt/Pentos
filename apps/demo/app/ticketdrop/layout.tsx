import type { Metadata } from 'next';
import type { ReactNode } from 'react';

export const metadata: Metadata = {
  title: 'TicketDrop · Pentos demo',
  description: 'HARBOR Demo Night: 20 tickets, 50 agents, 1 human.',
};

export default function TicketDropLayout({ children }: { children: ReactNode }) {
  return children;
}
