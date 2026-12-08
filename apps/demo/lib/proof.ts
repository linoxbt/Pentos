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
