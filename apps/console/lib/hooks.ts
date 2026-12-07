'use client';
import { chain } from './chain';
import { useAsync } from './use-async';
import { useWallet } from './wallet';

export function usePrincipal() {
  const { address, revision } = useWallet();
  return useAsync(async () => (address ? chain.principal(address) : null), [address, revision]);
}

export function useAgents() {
  const { address, revision } = useWallet();
  return useAsync(async () => (address ? chain.agentsOf(address) : []), [address, revision]);
}
