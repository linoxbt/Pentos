import { bech32 } from 'bech32';
import { bindPayload, didHash, signPayload } from '@pentos/shared';

export interface Attestation {
  address: string;
  did_hash: string;
  expiry: number;
  sig: string;
  attestor_pubkey: string;
  chain_id: string;
  contract: string;
}

/** Valid Bech32 account address (20 or 32 bytes) with the expected prefix. */
export function isValidAddress(address: string, prefix: string): boolean {
  if (typeof address !== 'string' || address.length > 90 || address !== address.toLowerCase()) return false;
  try {
    const { prefix: p, words } = bech32.decode(address);
    const len = bech32.fromWords(words).length;
    return p === prefix && (len === 20 || len === 32);
  } catch {
    return false;
  }
}

/**
 * Signs `pentos/bind/v1|chain|contract|address|did_hash|expiry`. The raw DID
 * never leaves this function: only its hash is returned and logged.
 */
export function createAttestation(p: {
  address: string;
  did: string;
  chainId: string;
  contract: string;
  privateKeyHex: string;
  pubkeyHex: string;
  ttlSecs: number;
  now?: number;
}): Attestation {
  const now = p.now ?? Math.floor(Date.now() / 1000);
  const did_hash = didHash(p.did);
  const expiry = now + p.ttlSecs;
  const payload = bindPayload({ chainId: p.chainId, contract: p.contract, owner: p.address, didHash: did_hash, expiry });
  return {
    address: p.address,
    did_hash,
    expiry,
    sig: signPayload(p.privateKeyHex, payload),
    attestor_pubkey: p.pubkeyHex,
    chain_id: p.chainId,
    contract: p.contract,
  };
}
