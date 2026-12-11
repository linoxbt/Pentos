'use client';
import { CosmWasmClient, SigningCosmWasmClient } from '@cosmjs/cosmwasm-stargate';
import { GasPrice } from '@cosmjs/stargate';
import type { OfflineSigner } from '@cosmjs/proto-signing';
import {
  parseContractError,
  type AgentView,
  type ContractErrorName,
  type ConfigResponse,
  type ExecuteMsg,
  type PrincipalView,
  type ReceiptView,
  type ReputationView,
  type ServiceView,
  type SpendResponse,
  withMinFee,
  cometClient,
} from '@pentos/shared';
import { config } from './config';
import { BridgeError, explainBridgeError } from './mepass-bridge';

let reader: Promise<CosmWasmClient> | null = null;
export function queryClient(): Promise<CosmWasmClient> {
  if (!config.chain.rpc) return Promise.reject(new Error('NEXT_PUBLIC_PENTOS_RPC is not set'));
  reader ??= cometClient(config.chain.rpc).then((c) => CosmWasmClient.create(c)).catch((e) => {
    reader = null;
    throw e;
  });
  return reader;
}

async function q<T>(msg: object): Promise<T> {
  if (!config.chain.contract) throw new Error('NEXT_PUBLIC_PENTOS_CONTRACT is not set');
  return (await queryClient()).queryContractSmart(config.chain.contract, msg) as Promise<T>;
}

export const chain = {
  config: () => q<ConfigResponse>({ config: {} }),
  principal: (owner: string) => q<PrincipalView | null>({ principal: { owner } }),
  agent: (agent_pubkey: string) => q<AgentView>({ agent: { agent_pubkey } }),
  async agentsOf(owner: string): Promise<AgentView[]> {
    const all: AgentView[] = [];
    let start_after: string | undefined;
    for (let i = 0; i < 100; i++) {
      const page = await q<AgentView[]>({ agents_of: { owner, start_after, limit: 30 } });
      all.push(...page);
      if (page.length < 30) break;
      start_after = page[page.length - 1]!.agent_pubkey;
    }
    return all;
  },
  vault: (owner: string) => q<string>({ vault: { owner } }),
  spend: (owner: string) => q<SpendResponse>({ spend: { owner } }),
  reputation: (owner: string) => q<ReputationView>({ reputation: { owner } }),
  service: (service_id: string) => q<ServiceView | null>({ service: { service_id } }),
  receipt: (service_id: string, epoch: number) => q<ReceiptView | null>({ receipt: { service_id, epoch } }),
  async balance(address: string): Promise<string> {
    return (await (await queryClient()).getBalance(address, config.chain.denom)).amount;
  },
};

/**
 * Which of these agent keys are registered on-chain (null = not found). After a wallet or
 * broadcast timeout the tx may still have landed, so check before calling it a failure.
 * Throws when the chain cannot be asked at all.
 */
export async function registeredAgents(pubkeys: string[]): Promise<Array<AgentView | null>> {
  return Promise.all(
    pubkeys.map((pk) =>
      chain.agent(pk).catch((e: Error) => {
        if (/not found/i.test(e.message)) return null;
        throw e;
      }),
    ),
  );
}

export interface ChainEventRow {
  txHash: string;
  height: number;
  time?: string;
  attrs: Record<string, string>;
}

/** Recent wasm-{type} events for an owner, newest first (CometBFT tx_search). */
export async function recentEvents(type: string, owner: string, limit = 10): Promise<ChainEventRow[]> {
  const client = await queryClient();
  const txs = await client.searchTx(`wasm-${type}.owner='${owner}'`);
  const rows: ChainEventRow[] = [];
  for (const tx of [...txs].sort((a, b) => b.height - a.height)) {
    for (const ev of tx.events) {
      if (ev.type !== `wasm-${type}`) continue;
      const attrs: Record<string, string> = {};
      for (const a of ev.attributes) attrs[a.key] = a.value;
      if (attrs._contract_address && attrs._contract_address !== config.chain.contract) continue;
      if (attrs.owner !== owner) continue;
      rows.push({ txHash: tx.hash, height: tx.height, attrs });
    }
    if (rows.length >= limit) break;
  }
  return rows.slice(0, limit);
}

export async function blockTime(height: number): Promise<string | undefined> {
  try {
    return (await (await queryClient()).getBlock(height)).header.time;
  } catch {
    return undefined;
  }
}

/** What each contract error means to the human using the console. */
/** One message per contract error; typed so a new contract error cannot ship without one. */
export const FRIENDLY: Record<ContractErrorName, string> = {
  Unauthorized: 'This wallet is not allowed to do that',
  InvalidSignature:
    'A signature did not verify: the attestation (attestor key and contract must match) or an agent key\'s registration proof. Nothing was changed',
  AttestationExpired: 'The ME ID check expired; try again',
  DidAlreadyBound: 'This ME ID is already bound to another address',
  DidUnbound: 'The admin unbound this wallet from that ME ID; bind it from another wallet',
  AddressAlreadyBound: 'This address is already bound to a different ME ID',
  NotBound: 'Bind your ME ID first',
  AgentExists: 'One of these agent keys is already registered',
  AgentNotFound: 'Agent not found',
  AgentInvalid: 'That agent can no longer act: it is revoked or expired, or its owner is no longer bound',
  TooManyAgents: 'You have reached the maximum number of active agents',
  BatchTooLarge: 'At most 50 agents per transaction',
  InvalidScope: 'One of the scopes is not allowed',
  InvalidPubkey: 'Invalid agent public key',
  InvalidField: 'One of the values is out of range',
  BadNonce: 'The payment nonce is out of date (another payment went first); retry',
  IntentExpired: 'The signed payment expired before it reached the chain; retry',
  AgentCapExceeded: 'This agent has reached its daily spending cap',
  HumanCapExceeded: 'Your daily spending cap for all agents is reached',
  InsufficientVault: 'The vault does not hold that much',
  InsufficientBond: 'The bond is too small for that',
  WrongDenom: 'Deposits must be in MEC',
  ServiceExists: 'A service with that id is already registered',
  ServiceNotFound: 'No service with that id is registered',
  ReceiptExists: 'A receipt for that epoch was already posted',
  FutureEpoch: 'That epoch has not ended yet',
  PipeInField: 'Labels and other text fields cannot contain the | character',
  NonPayable: 'This action does not take funds; send it without MEC attached',
  EmptyBatch: 'Add at least one agent',
  InvalidMigration: 'The contract migration was refused',
  ReportNotFound: 'No report with that id was filed',
  ReportVoided: 'That report was already voided',
  NotUnbound: 'That wallet was never unbound from this ME ID, so there is nothing to lift',
  ServiceChanged: 'The service changed after it was checked; check it again before verifying',
};

export class TxError extends Error {
  constructor(message: string, readonly contractError?: string) {
    super(message);
    this.name = 'TxError';
  }
}

/** Human-readable reason for a failed tx: the contract error name when there is one. */
export function explainTxError(e: unknown): TxError {
  if (e instanceof BridgeError) return new TxError(explainBridgeError(e));
  const msg = (e as Error)?.message ?? String(e);
  if (/Request rejected|rejected by user|User denied/i.test(msg)) return new TxError('You declined in the wallet');
  const name = parseContractError(msg);
  if (name) return new TxError(FRIENDLY[name] ?? name, name);
  if (/insufficient funds/i.test(msg)) return new TxError('Not enough MEC in the wallet for this and the fee');
  return new TxError(msg.length > 240 ? `${msg.slice(0, 240)}…` : msg);
}

export async function signingClient(signer: OfflineSigner): Promise<SigningCosmWasmClient> {
  if (!config.chain.rpc) throw new Error('NEXT_PUBLIC_PENTOS_RPC is not set');
  const client = await SigningCosmWasmClient.createWithSigner(await cometClient(config.chain.rpc), signer, { gasPrice: GasPrice.fromString(config.gasPrice) });
  // ME Hub refuses any fee under a flat 10000 umec, whatever the gas
  return withMinFee(client, { gasPrice: config.gasPrice, minFee: config.minFee });
}

/**
 * What the console signs with: a CosmJS signing client (Keplr, the devnet mnemonic) or the
 * ME Pass mini app bridge. SigningCosmWasmClient fits this shape as is.
 */
export interface ContractSigner {
  execute(
    sender: string,
    contract: string,
    msg: ExecuteMsg,
    fee: number,
    memo: string,
    funds?: Array<{ denom: string; amount: string }>,
  ): Promise<{ transactionHash: string; height: number }>;
  disconnect(): void;
}

/** Execute on the Pentos contract. Gas = simulated x 1.5 (ME SDK fee policy). */
export async function execute(
  client: ContractSigner,
  sender: string,
  msg: ExecuteMsg,
  fundsUmec?: string,
): Promise<{ txHash: string; height: number }> {
  try {
    const funds = fundsUmec && fundsUmec !== '0' ? [{ denom: config.chain.denom, amount: fundsUmec }] : undefined;
    const r = await client.execute(sender, config.chain.contract, msg, 1.5, 'pentos console', funds);
    return { txHash: r.transactionHash, height: r.height };
  } catch (e) {
    throw explainTxError(e);
  }
}
