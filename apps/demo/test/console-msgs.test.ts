import { describe, expect, it } from 'vitest';
import { generateKey, leafHashHex, sha256Hex, hexToBytes, bytesToHex, registerPayload, verifyPayload, type AgentView } from '@pentos/shared';
import {
  agentsFile,
  agentStatus,
  batchLabels,
  bindMsg,
  expiryFromDays,
  generateAgents,
  InputError,
  mecToUmec,
  parseScopes,
  positiveUmec,
  registerAgentsMsg,
  revokeAllMsg,
  setHumanCapMsg,
  umecToMec,
  updateAgentMsg,
  withdrawMsg,
} from '@/lib/msgs';
import { verifyUsageProof } from '@/lib/proof';
import { detectProviders } from '@/lib/providers';
import { readConfig, txLink } from '@/lib/config';

const NOW = 1_765_000_000;
const draft = { label: 'bot', scopes: ['tickets:buy', 'api:read'], dailyCapUmec: '0', expiry: NOW + 86400 };
const ctx = { chainId: 'mechain_400-1', contract: 'me1contract', owner: 'me1owner' };

describe('message builders', () => {
  it('validates scopes like the contract', () => {
    expect(parseScopes('tickets:buy, api:read  pay pay')).toEqual(['tickets:buy', 'api:read', 'pay']);
    expect(() => parseScopes('')).toThrow(InputError);
    expect(() => parseScopes(['Tickets'])).toThrow(/not a scope/);
    expect(() => parseScopes(['a'.repeat(33)])).toThrow(/not a scope/);
    expect(() => parseScopes(Array.from({ length: 17 }, (_, i) => `s${i}`))).toThrow(/At most 16/);
  });

  it('converts MEC to base units without floating point', () => {
    expect(mecToUmec('0.1', 6)).toBe('100000');
    expect(mecToUmec('1.000001', 6)).toBe('1000001');
    expect(mecToUmec('', 6)).toBe('0');
    expect(mecToUmec('2', 8)).toBe('200000000');
    expect(() => mecToUmec('1e3', 6)).toThrow(InputError);
    expect(() => mecToUmec('-1', 6)).toThrow(InputError);
    expect(() => mecToUmec('0.0000001', 6)).toThrow(InputError);
    expect(() => positiveUmec('0', 6)).toThrow(/more than 0/);
    expect(umecToMec('100000', 6)).toBe('0.1');
  });

  it('numbers batch labels within 32 characters', () => {
    expect(batchLabels('bot', 1)).toEqual(['bot']);
    expect(batchLabels('bot', 3)).toEqual(['bot-01', 'bot-02', 'bot-03']);
    const long = batchLabels('x'.repeat(32), 50);
    expect(long).toHaveLength(50);
    expect(long.every((l) => l.length <= 32)).toBe(true);
    expect(new Set(long).size).toBe(50);
    expect(() => batchLabels(' ', 2)).toThrow(/label/);
  });

  it('generates keys client-side and registers only public keys, each signing its registration', () => {
    const { keys, msg } = generateAgents(draft, 50, ctx);
    expect(keys).toHaveLength(50);
    const agents = (msg as unknown as { register_agents: { agents: Array<Record<string, unknown>> } }).register_agents.agents;
    expect(agents).toHaveLength(50);
    expect(agents[0]).toEqual({
      agent_pubkey: keys[0]!.agent_pubkey,
      label: 'bot-01',
      scopes: draft.scopes,
      daily_spend_cap: '0',
      expiry: draft.expiry,
      sig: agents[0]!.sig,
    });
    keys.forEach((k, i) => {
      const payload = registerPayload({ ...ctx, agentPubkey: k.agent_pubkey });
      expect(verifyPayload(k.agent_pubkey, payload, agents[i]!.sig as string)).toBe(true);
    });
    const json = JSON.stringify(msg);
    for (const k of keys) expect(json).not.toContain(k.private_key);
    expect(() => generateAgents(draft, 51, ctx)).toThrow(/1 to 50/);
    expect(() => generateAgents(draft, 0, ctx)).toThrow(/1 to 50/);
  });

  it('rejects bad or duplicate pubkeys and missing proofs', () => {
    const { pubkeyHex } = generateKey();
    const sig = 'ab'.repeat(64);
    expect(() => registerAgentsMsg([{ ...draft, pubkey: 'zz', sig }])).toThrow(/compressed/);
    expect(() => registerAgentsMsg([{ ...draft, pubkey: pubkeyHex, sig }, { ...draft, pubkey: pubkeyHex.toUpperCase(), sig }])).toThrow(/Duplicate/);
    expect(() => registerAgentsMsg([{ ...draft, pubkey: pubkeyHex, sig: '' }])).toThrow(/signature/);
  });

  it('sends only changed fields on update', () => {
    const a: AgentView = {
      agent_pubkey: '02' + 'ab'.repeat(32),
      owner: 'me1x',
      did_hash: 'aa',
      label: 'bot',
      scopes: ['api:read'],
      daily_spend_cap: '0',
      expiry: NOW,
      epoch: 0,
      principal_epoch: 0,
      nonce: 0,
      valid: true,
      reason: null,
    };
    expect(updateAgentMsg(a, { label: 'bot', scopes: ['api:read'], dailyCapUmec: '0' })).toBeNull();
    expect(updateAgentMsg(a, { scopes: ['api:read', 'pay'], dailyCapUmec: '5000' })).toEqual({
      update_agent: { agent_pubkey: a.agent_pubkey, scopes: ['api:read', 'pay'], daily_spend_cap: '5000' },
    });
    expect(updateAgentMsg(a, { expiry: NOW + 10 })).toEqual({ update_agent: { agent_pubkey: a.agent_pubkey, expiry: NOW + 10 } });
    expect(agentStatus(a)).toBe('active');
    expect(agentStatus({ ...a, valid: false, reason: 'epoch' })).toBe('epoch');
  });

  it('binds or refreshes depending on the current principal', () => {
    const att = { address: 'me1x', did_hash: 'd1', expiry: NOW + 600, sig: 'ab' };
    expect(bindMsg(att, null)).toEqual({ bind_principal: { did_hash: 'd1', expiry: NOW + 600, attestor_sig: 'ab' } });
    expect(bindMsg(att, { did_hash: 'd1', bound: false })).toEqual({ refresh_binding: { expiry: NOW + 600, attestor_sig: 'ab' } });
    // a different DID on this address: let the contract answer AddressAlreadyBound
    expect(bindMsg(att, { did_hash: 'd2', bound: true })).toHaveProperty('bind_principal');
  });

  it('builds the vault and kill-switch messages', () => {
    expect(revokeAllMsg()).toEqual({ revoke_all: {} });
    expect(withdrawMsg('5')).toEqual({ withdraw: { amount: '5' } });
    expect(setHumanCapMsg('100000')).toEqual({ set_human_cap: { daily_cap: '100000' } });
    expect(expiryFromDays(30, NOW)).toBe(NOW + 30 * 86400);
    expect(expiryFromDays(365, NOW)).toBe(NOW + 365 * 86400);
    expect(() => expiryFromDays(0, NOW)).toThrow(/1 to 365/);
    expect(() => expiryFromDays(366, NOW)).toThrow(/1 to 365/);
  });

  it('writes agents.json in the swarm format', () => {
    const { keys } = generateAgents(draft, 2, ctx);
    const f = JSON.parse(agentsFile(keys, { chainId: 'c', contract: 'me1c', owner: 'me1o' }));
    expect(f).toMatchObject({ pentos: '1', chain_id: 'c', contract: 'me1c', owner: 'me1o' });
    expect(f.agents[1]).toEqual(keys[1]);
  });
});

describe('usage proof check', () => {
  // a 3-leaf sorted-pair tree, built by hand
  const did = 'a1'.repeat(32);
  const leaves = [leafHashHex(did, 7), leafHashHex('b2'.repeat(32), 3), leafHashHex('c3'.repeat(32), 1)];
  const h = (a: string, b: string) => {
    const [x, y] = a <= b ? [a, b] : [b, a];
    const buf = new Uint8Array(64);
    buf.set(hexToBytes(x));
    buf.set(hexToBytes(y), 32);
    return sha256Hex(buf);
  };
  const n01 = h(leaves[0]!, leaves[1]!);
  const root = h(n01, leaves[2]!);
  const proof = { epoch: 9, did_hash: did, units: 7, leaf: leaves[0]!, proof: [leaves[1]!, leaves[2]!], root };

  it('accepts a proof that reaches the on-chain root', () => {
    expect(verifyUsageProof(proof, root, did)).toEqual({ ok: true });
  });
  it('rejects inflated units, a different root, or another human', () => {
    expect(verifyUsageProof({ ...proof, units: 6 }, root, did).ok).toBe(false);
    expect(verifyUsageProof(proof, bytesToHex(new Uint8Array(32)), did).why).toMatch(/on-chain/);
    expect(verifyUsageProof(proof, root, 'b2'.repeat(32)).why).toMatch(/another human/);
  });
});

describe('wallet detection and config', () => {
  const fake = () => ({ enable: async () => {}, getOfflineSigner: () => ({}) as never });
  it('prefers a dedicated ME Pass object, labels Keplr inside ME Pass, and finds Leap', () => {
    expect(detectProviders({})).toEqual([]);
    const k = fake();
    expect(detectProviders({ keplr: k }).map((p) => p.name)).toEqual(['Keplr']);
    expect(detectProviders({ keplr: k, navigator: { userAgent: 'Mozilla/5.0 MEPass/1.2' } }).map((p) => p.name)).toEqual(['ME Pass']);
    const m = fake();
    expect(detectProviders({ mepass: m, keplr: k, leap: fake() }).map((p) => `${p.id}:${p.name}`)).toEqual(['mepass:ME Pass', 'keplr:Keplr', 'leap:Leap']);
    expect(detectProviders({ keplr: { enable: 1 } })).toEqual([]);
  });

  it('never enables the mnemonic signer on ME Hub', () => {
    expect(readConfig({ chainId: 'mechain_400-1', devSigner: '1' }).devSigner).toBe(false);
    expect(readConfig({ chainId: 'pentos-devnet-1', devSigner: '1' }).devSigner).toBe(true);
    expect(readConfig({ chainId: 'mechain_400-1' }).chain.decimals).toBe(8);
    expect(readConfig({ chainId: 'pentos-devnet-1' }).chain.decimals).toBe(6);
    expect(readConfig({ chainId: 'mechain_400-1', decimals: '6' }).chain.decimals).toBe(6);
    expect(readConfig({}).chain.chainId).toBe('mechain_400-1');
    const c = readConfig({ services: 'http://a:3000/, http://b ', explorerTx: 'https://x/tx/{hash}' });
    expect(c.services).toEqual(['http://a:3000', 'http://b']);
    expect(txLink('AB', c)).toBe('https://x/tx/AB');
    expect(txLink('AB', readConfig({ rest: 'http://r/' }))).toBe('http://r/cosmos/tx/v1beta1/txs/AB');
  });
});

describe('proof check against the gateway tree', () => {
  it('verifies every proof the gateway produces, for odd and even trees', async () => {
    const { buildReceipt, proofFor } = await import('@pentos/gateway');
    for (const n of [1, 2, 3, 7, 50]) {
      const usage: Record<string, string> = {};
      for (let i = 0; i < n; i++) usage[sha256Hex(`human-${i}`)] = String(i + 1);
      const built = buildReceipt(usage)!;
      for (const did of Object.keys(usage)) {
        const p = proofFor(built.leaves, 3, did)!;
        expect(verifyUsageProof(p, built.root, did)).toEqual({ ok: true });
        expect(verifyUsageProof({ ...p, units: p.units + 1 }, built.root, did).ok).toBe(false);
      }
    }
  });
});
