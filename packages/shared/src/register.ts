/**
 * Agent registration proof (RegisterAgents). Each new agent signs
 *
 *   pentos/reg/v1|{chain_id}|{contract_addr}|{owner_addr}|{agent_pubkey_hex}
 *
 * with its own key, so nobody can register (and squat) a public key they do
 * not hold. Must match `register_payload` in contracts/pentos/src/sig.rs byte
 * for byte; test/golden.json is checked by both vitest and `cargo test`.
 */
import { PipeInFieldError, pubkeyFromPrivate, signPayload } from './payloads';
import type { NewAgent } from './types';

export const REG_DOMAIN = 'pentos/reg/v1';

export interface RegisterFields {
  chainId: string;
  contract: string;
  /** the human's address that sends RegisterAgents */
  owner: string;
  /** 33-byte compressed pubkey, hex (lowercased here) */
  agentPubkey: string;
}

function field(name: string, value: string): string {
  if (value.includes('|')) throw new PipeInFieldError(name);
  return value;
}

/** pentos/reg/v1|{chain_id}|{contract_addr}|{owner_addr}|{agent_pubkey_hex} */
export function registerPayload(p: RegisterFields): string {
  return [
    REG_DOMAIN,
    field('chainId', p.chainId),
    field('contract', p.contract),
    field('owner', p.owner),
    field('agentPubkey', p.agentPubkey.toLowerCase()),
  ].join('|');
}

/** The agent key's signature over its registration payload (hex, 128 chars): NewAgent.sig. */
export function signRegistration(agentPrivateKeyHex: string, p: Omit<RegisterFields, 'agentPubkey'>): string {
  const agentPubkey = pubkeyFromPrivate(agentPrivateKeyHex);
  return signPayload(agentPrivateKeyHex, registerPayload({ ...p, agentPubkey }));
}

/**
 * A complete NewAgent for RegisterAgents, signed by the agent's own key.
 * The private key never leaves this function's caller.
 */
export function signedNewAgent(
  agentPrivateKeyHex: string,
  ctx: Omit<RegisterFields, 'agentPubkey'>,
  agent: Omit<NewAgent, 'agent_pubkey' | 'sig'>,
): NewAgent {
  return {
    agent_pubkey: pubkeyFromPrivate(agentPrivateKeyHex),
    ...agent,
    sig: signRegistration(agentPrivateKeyHex, ctx),
  };
}
