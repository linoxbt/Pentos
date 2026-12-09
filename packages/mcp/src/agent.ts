import { PentosAgent } from '@pentos/agent';
import type { McpConfig } from './config';

export function agentFromConfig(cfg: McpConfig): PentosAgent {
  return PentosAgent.fromKey(cfg.agentKey, {
    rpc: cfg.rpc,
    contract: cfg.contract,
    chainId: cfg.chainId,
    relayerUrl: cfg.relayerUrl,
    // the SDK verifies claimed service ids on-chain whenever rpc + contract are set
    ...(cfg.verifyService !== undefined ? { verifyService: cfg.verifyService } : {}),
  });
}
