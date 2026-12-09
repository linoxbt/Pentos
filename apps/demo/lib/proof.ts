import { bytesToHex, hexToBytes, leafHashHex, sha256Hex } from '@pentos/shared';

export interface UsageProof {
  epoch: number;
  did_hash: string;
  units: number;
  leaf: string;
  proof: string[];
  root: string;
}

/**
 * Check a gateway's usage proof against the root posted on-chain. The leaf is
 * recomputed from (did_hash, units), so the gateway cannot hand over a leaf
 * that says something else. Sorted-pair sha256, as in the gateway's tree.
 */
export function verifyUsageProof(p: UsageProof, onChainRoot: string, myDidHash: string): { ok: boolean; why?: string } {
  if (p.did_hash.toLowerCase() !== myDidHash.toLowerCase()) return { ok: false, why: 'proof is for another human' };
  const leaf = leafHashHex(p.did_hash, p.units);
  if (leaf !== p.leaf.toLowerCase()) return { ok: false, why: 'leaf does not match the units claimed' };
  let node = hexToBytes(leaf);
  for (const sib of p.proof) {
    const s = hexToBytes(sib);
    const [a, b] = bytesToHex(node) <= bytesToHex(s) ? [node, s] : [s, node];
    const buf = new Uint8Array(a.length + b.length);
    buf.set(a);
    buf.set(b, a.length);
    node = hexToBytes(sha256Hex(buf));
  }
  const root = bytesToHex(node);
  if (root !== onChainRoot.toLowerCase()) return { ok: false, why: 'root does not match the on-chain receipt' };
  return { ok: true };
}

export type ProofCheck = { tone: 'ok' | 'neutral' | 'bad'; text: string };

/**
 * What a proof request's answer means, before any Merkle check. Only an explicit
 * "this human had no usage in this epoch" answer is good news; a bare 404 (the
 * gateway may have lost or never stored the epoch's leaves), other statuses and
 * network errors are "proof unavailable", never a green result.
 */
export function proofResponseState(
  status: number | 'network_error',
  body: { error?: string } | null,
  ctx: { epoch: number; humans: number; totalUnits: number },
): ProofCheck | 'verify' {
  if (status === 200) return 'verify';
  const code = body?.error;
  if (status === 404 && (code === 'no_usage' || code === 'not_in_epoch' || code === 'no_usage_in_epoch')) {
    return { tone: 'ok', text: `No usage by you in epoch ${ctx.epoch} (${ctx.humans} humans, ${ctx.totalUnits} units)` };
  }
  if (status === 404) {
    return {
      tone: 'neutral',
      text: `Proof unavailable for epoch ${ctx.epoch}: this gateway has no proof for you (${code ?? 'not found'}). Either you had no usage then, or it no longer holds that epoch's data.`,
    };
  }
  if (status === 'network_error') return { tone: 'neutral', text: 'Proof unavailable: the gateway could not be reached' };
  return { tone: 'neutral', text: `Proof unavailable: the gateway answered HTTP ${status}${code ? ` (${code})` : ''}` };
}
