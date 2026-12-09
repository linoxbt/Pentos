import { MerkleTree } from 'merkletreejs';
import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex, hexToBytes, leafHashHex } from '@pentos/shared';

/**
 * Epoch usage receipts (spec 11.6). Leaves are
 *   sha256("pentos/leaf/v1|" + did_hash + "|" + units)
 * sorted by did_hash; the tree is merkletreejs with sha256 and sortPairs, so a
 * proof verifies by hashing sorted pairs upward (verifyProof below).
 */

export interface ReceiptLeaf {
  did_hash: string;
  units: number;
  leaf: string;
}

export interface BuiltReceipt {
  leaves: ReceiptLeaf[];
  root: string;
  totalUnits: number;
  humans: number;
}

const hash = (data: Buffer) => Buffer.from(sha256(data));

function tree(leaves: ReceiptLeaf[]): MerkleTree {
  return new MerkleTree(
    leaves.map((l) => Buffer.from(hexToBytes(l.leaf))),
    hash,
    { sortPairs: true },
  );
}

/** Build leaves and root from an HGETALL of pentos:u:{service}:{epoch}. Null when there is no usage. */
export function buildReceipt(usage: Record<string, string>): BuiltReceipt | null {
  const leaves = Object.entries(usage)
    .map(([did_hash, u]) => ({ did_hash, units: Number(u) }))
    .filter((l) => Number.isSafeInteger(l.units) && l.units > 0)
    .sort((a, b) => (a.did_hash < b.did_hash ? -1 : a.did_hash > b.did_hash ? 1 : 0))
    .map((l) => ({ ...l, leaf: leafHashHex(l.did_hash, l.units) }));
  if (leaves.length === 0) return null;
  return {
    leaves,
    root: tree(leaves).getRoot().toString('hex'),
    totalUnits: leaves.reduce((s, l) => s + l.units, 0),
    humans: leaves.length,
  };
}

export interface UsageProof {
  epoch: number;
  did_hash: string;
  units: number;
  leaf: string;
  proof: string[];
  root: string;
}

export function proofFor(leaves: ReceiptLeaf[], epoch: number, didHash: string): UsageProof | null {
  return new ProofIndex(leaves, epoch).get(didHash);
}

/** One epoch's tree, built once and asked for many proofs (the proof endpoint is public). */
export class ProofIndex {
  private readonly t: ReturnType<typeof tree>;
  private readonly byDid: Map<string, ReceiptLeaf>;
  private readonly root: string;
  constructor(
    leaves: ReceiptLeaf[],
    readonly epoch: number,
  ) {
    this.t = tree(leaves);
    this.root = this.t.getRoot().toString('hex');
    this.byDid = new Map(leaves.map((l) => [l.did_hash, l]));
  }
  get(didHash: string): UsageProof | null {
    const l = this.byDid.get(didHash);
    if (!l) return null;
    return {
      epoch: this.epoch,
      did_hash: l.did_hash,
      units: l.units,
      leaf: l.leaf,
      proof: this.t.getProof(Buffer.from(hexToBytes(l.leaf))).map((p) => p.data.toString('hex')),
      root: this.root,
    };
  }
}

/** Verify a sorted-pairs sha256 Merkle proof. Anyone can run this against Receipt.merkle_root. */
export function verifyProof(leafHex: string, proof: readonly string[], rootHex: string): boolean {
  let node = hexToBytes(leafHex);
  for (const sib of proof) {
    const s = hexToBytes(sib);
    const [a, b] = bytesToHex(node) <= bytesToHex(s) ? [node, s] : [s, node];
    const buf = new Uint8Array(a.length + b.length);
    buf.set(a);
    buf.set(b, a.length);
    node = sha256(buf);
  }
  return bytesToHex(node) === rootHex.toLowerCase();
}
