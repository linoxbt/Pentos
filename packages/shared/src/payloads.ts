/**
 * Canonical Pentos payloads (spec 8.5). This is the ONLY place clients build
 * signed strings. It must match contracts/pentos/src/sig.rs byte for byte;
 * test/golden.json is checked by both the vitest suite and `cargo test`.
 */
import { hmac } from '@noble/hashes/hmac.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex, hexToBytes, utf8ToBytes } from '@noble/hashes/utils.js';
import * as secp from '@noble/secp256k1';

// Enable noble's synchronous API (RFC 6979 deterministic signatures).
secp.hashes.sha256 = sha256;
secp.hashes.hmacSha256 = (key: Uint8Array, msg: Uint8Array) => hmac(sha256, key, msg);

export const DOMAIN = {
  bind: 'pentos/bind/v1',
  pay: 'pentos/pay/v1',
  req: 'pentos/req/v1',
  did: 'pentos/did/v1',
  leaf: 'pentos/leaf/v1',
} as const;

export class PipeInFieldError extends Error {
  constructor(readonly field: string) {
    super(`PipeInField: "${field}" must not contain "|"`);
    this.name = 'PipeInFieldError';
  }
}

type Scalar = string | number | bigint;

function f(name: string, value: Scalar): string {
  if (typeof value === 'number' && !Number.isSafeInteger(value)) {
    throw new RangeError(`${name} must be a safe integer, got ${value}`);
  }
  const s = String(value);
  if (s.includes('|')) throw new PipeInFieldError(name);
  return s;
}

const join = (parts: string[]) => parts.join('|');

export interface BindFields {
  chainId: string;
  contract: string;
  owner: string;
  didHash: string;
  expiry: number;
}

/** pentos/bind/v1|{chain_id}|{contract_addr}|{owner_addr}|{did_hash}|{expiry_unix} */
export function bindPayload(p: BindFields): string {
  return join([
    DOMAIN.bind,
    f('chainId', p.chainId),
    f('contract', p.contract),
    f('owner', p.owner),
    f('didHash', p.didHash),
    f('expiry', p.expiry),
  ]);
}

/** Canonical unsigned decimal, as Rust's Uint128::to_string() prints it. */
export const CANONICAL_UINT = /^(0|[1-9][0-9]*)$/;

export interface PayFields {
  chainId: string;
  contract: string;
  agentPubkey: string;
  to: string;
  /** base units (umec), decimal string or bigint */
  amount: string | bigint;
  nonce: number | bigint;
  expiry: number;
}

/** pentos/pay/v1|{chain_id}|{contract_addr}|{agent_pubkey_hex}|{to_addr}|{amount_umec}|{nonce}|{expiry_unix} */
export function payPayload(p: PayFields): string {
  const amount = typeof p.amount === 'bigint' ? p.amount.toString() : p.amount;
  // The contract rebuilds the payload with Uint128::to_string(), so only the
  // canonical decimal form (no sign, no leading zeros) can ever verify.
  if (typeof amount !== 'string' || !CANONICAL_UINT.test(amount)) {
    throw new RangeError(`amount must be a canonical base-unit integer (no sign or leading zeros), got ${amount}`);
  }
  return join([
    DOMAIN.pay,
    f('chainId', p.chainId),
    f('contract', p.contract),
    f('agentPubkey', p.agentPubkey.toLowerCase()),
    f('to', p.to),
    amount,
    f('nonce', p.nonce),
    f('expiry', p.expiry),
  ]);
}

export interface RequestFields {
  serviceId: string;
  method: string;
  /**
   * Path plus query string exactly as sent, e.g. "/tickets?x=1". See
   * canonicalPathAndQuery for the one normalisation applied.
   */
  pathAndQuery: string;
  /** hex(sha256(raw body bytes)); use bodyHashHex() */
  bodySha256Hex: string;
  ts: number;
  nonceHex: string;
}

/**
 * Canonical path rule for signed requests: the request-target exactly as sent
 * (no percent-decoding, no dot-segment removal, query order kept), except that
 * an empty query is dropped: "/a?" signs as "/a". WHATWG URL (the SDK) reports
 * an empty search as '' while servers that keep the raw target (Express
 * originalUrl) keep the bare '?', so both sides must normalise it away.
 */
export function canonicalPathAndQuery(pathAndQuery: string): string {
  const q = pathAndQuery.indexOf('?');
  return q !== -1 && q === pathAndQuery.length - 1 ? pathAndQuery.slice(0, -1) : pathAndQuery;
}

/** pentos/req/v1|{service_id}|{METHOD}|{path_and_query}|{sha256(body)_hex}|{ts_unix}|{nonce_hex} */
export function requestPayload(p: RequestFields): string {
  return join([
    DOMAIN.req,
    f('serviceId', p.serviceId),
    f('method', p.method.toUpperCase()),
    f('pathAndQuery', canonicalPathAndQuery(p.pathAndQuery)),
    f('bodySha256Hex', p.bodySha256Hex),
    f('ts', p.ts),
    f('nonceHex', p.nonceHex),
  ]);
}

const toBytes = (data: string | Uint8Array) => (typeof data === 'string' ? utf8ToBytes(data) : data);

export function sha256Hex(data: string | Uint8Array): string {
  return bytesToHex(sha256(toBytes(data)));
}

/** hex(sha256(raw body bytes)). An empty or missing body hashes the empty string. */
export function bodyHashHex(body?: string | Uint8Array | null): string {
  return sha256Hex(body ?? '');
}

/** did_hash = sha256("pentos/did/v1|" + did) as lowercase hex. The only identity value Pentos stores. */
export function didHash(did: string): string {
  return sha256Hex(`${DOMAIN.did}|${did}`);
}

/** Receipt leaf = sha256("pentos/leaf/v1|" + did_hash + "|" + units). */
export function leafHash(didHashHex: string, units: number | bigint): Uint8Array {
  return sha256(utf8ToBytes(`${DOMAIN.leaf}|${f('didHash', didHashHex)}|${f('units', units)}`));
}

export function leafHashHex(didHashHex: string, units: number | bigint): string {
  return bytesToHex(leafHash(didHashHex, units));
}

/** 33-byte compressed pubkey, hex. */
export function pubkeyFromPrivate(privateKeyHex: string): string {
  return bytesToHex(secp.getPublicKey(hexToBytes(privateKeyHex), true));
}

/** 64-byte compact r||s (low-S) signature over sha256(utf8(payload)), hex (128 chars). */
export function signPayload(privateKeyHex: string, payload: string): string {
  const digest = sha256(utf8ToBytes(payload));
  const sig = secp.sign(digest, hexToBytes(privateKeyHex), { prehash: false, lowS: true });
  return bytesToHex(sig);
}

export function verifyPayload(pubkeyHex: string, payload: string, sigHex: string): boolean {
  try {
    const digest = sha256(utf8ToBytes(payload));
    return secp.verify(hexToBytes(sigHex), digest, hexToBytes(pubkeyHex), { prehash: false, lowS: true });
  } catch {
    return false;
  }
}

/** Fresh random secp256k1 key. Never log the private key. */
export function generateKey(): { privateKeyHex: string; pubkeyHex: string } {
  const { secretKey } = secp.keygen();
  const privateKeyHex = bytesToHex(secretKey);
  return { privateKeyHex, pubkeyHex: pubkeyFromPrivate(privateKeyHex) };
}

/** 16 random bytes, hex: the X-Pentos-Nonce header. */
export function randomNonceHex(): string {
  return bytesToHex(secp.etc.randomBytes(16));
}

export { bytesToHex, hexToBytes };
