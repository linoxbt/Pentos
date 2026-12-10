import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  generateKey,
  parseContractError,
  PipeInFieldError,
  pubkeyFromPrivate,
  registerPayload,
  sha256Hex,
  signedNewAgent,
  signPayload,
  signRegistration,
  verifyPayload,
} from '../src/index';

const golden = JSON.parse(readFileSync(new URL('./golden.json', import.meta.url), 'utf8'));

describe('registration proof (shared with cargo test)', () => {
  it.each(golden.register as any[])('$kind payload, hash and signature', (v: any) => {
    const f = v.fields;
    const payload = registerPayload({ chainId: f.chain_id, contract: f.contract, owner: f.owner, agentPubkey: f.agent_pubkey });
    expect(payload).toBe(v.payload);
    expect(sha256Hex(payload)).toBe(v.sha256);
    expect(pubkeyFromPrivate(v.private_key)).toBe(f.agent_pubkey);
    expect(signPayload(v.private_key, payload)).toBe(v.sig);
    expect(signRegistration(v.private_key, { chainId: f.chain_id, contract: f.contract, owner: f.owner })).toBe(v.sig);
    expect(verifyPayload(v.pubkey, payload, v.sig)).toBe(true);
  });

  it('lowercases the pubkey and rejects pipes', () => {
    expect(registerPayload({ chainId: 'c', contract: 'k', owner: 'o', agentPubkey: '02AB' })).toBe('pentos/reg/v1|c|k|o|02ab');
    expect(() => registerPayload({ chainId: 'c', contract: 'k', owner: 'o|x', agentPubkey: '02' })).toThrow(PipeInFieldError);
  });

  it('builds a signed NewAgent bound to one owner', () => {
    const { privateKeyHex, pubkeyHex } = generateKey();
    const ctx = { chainId: 'mechain_400-1', contract: 'me1contract', owner: 'me1owner' };
    const a = signedNewAgent(privateKeyHex, ctx, { label: 'bot', scopes: ['pay'], daily_spend_cap: '0', expiry: 1 });
    expect(a).toEqual({ agent_pubkey: pubkeyHex, label: 'bot', scopes: ['pay'], daily_spend_cap: '0', expiry: 1, sig: a.sig });
    expect(verifyPayload(pubkeyHex, registerPayload({ ...ctx, agentPubkey: pubkeyHex }), a.sig)).toBe(true);
    expect(verifyPayload(pubkeyHex, registerPayload({ ...ctx, owner: 'me1other', agentPubkey: pubkeyHex }), a.sig)).toBe(false);
    expect(JSON.stringify(a)).not.toContain(privateKeyHex);
  });

  it('knows the new contract error names', () => {
    expect(parseContractError('NonPayable: execute wasm contract failed')).toBe('NonPayable');
    expect(parseContractError('EmptyBatch: execute wasm contract failed')).toBe('EmptyBatch');
    expect(parseContractError('InvalidMigration: downgrade from 9.0.0 to 0.2.0')).toBe('InvalidMigration');
    expect(parseContractError('ReportNotFound: execute wasm contract failed')).toBe('ReportNotFound');
    expect(parseContractError('ReportVoided: execute wasm contract failed')).toBe('ReportVoided');
    expect(parseContractError('NotUnbound: execute wasm contract failed')).toBe('NotUnbound');
    expect(parseContractError('ServiceChanged: url: execute wasm contract failed')).toBe('ServiceChanged');
    // DidUnbound is not mistaken for NotUnbound, nor the other way round
    expect(parseContractError('DidUnbound: execute wasm contract failed')).toBe('DidUnbound');
  });
});
