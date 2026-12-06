// Deterministic property-based fuzz tests for Agent Garden security boundaries (#17).
// Uses a fixed-seed PRNG so every failure is 100% reproducible locally and in CI.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  decodeJobEscrowAccount,
  formatSol,
  isValidSolanaAddress,
  solToLamports,
  splitLamports,
} from '../src/lib/solana.ts';
import {
  isValidSolanaTxSignature,
  parsePayPerCallHeader,
} from '../src/lib/x402.ts';
import { isSafePublicAgentEndpoint } from '../src/lib/agent-endpoint.ts';
import { decryptFromAgent, generateAgentKeys } from '../src/lib/crypto.ts';

function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function randomString(rng, maxLen = 180) {
  const alphabet =
    'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789-_=+/.:@!#$%^&*()[]{}"\'\\<>\r\n\0\t 🌱';
  const len = Math.floor(rng() * maxLen);
  let out = '';
  for (let i = 0; i < len; i++) {
    out += alphabet[Math.floor(rng() * alphabet.length)];
  }
  return out;
}

test('Fuzz: Solana numeric & address validators never throw unhandled exceptions', () => {
  const rng = mulberry32(0x5eed1337);
  const edgeNumbers = [NaN, Infinity, -Infinity, -0, 0, -1, 1e20, Number.MAX_SAFE_INTEGER, 'NaN', 'Infinity', ''];

  for (const val of edgeNumbers) {
    const lamports = solToLamports(val);
    assert.equal(typeof lamports, 'number');
    assert.ok(Number.isFinite(lamports) && lamports >= 0);
  }

  for (let i = 0; i < 1000; i++) {
    const s = randomString(rng, 120);
    assert.equal(typeof isValidSolanaAddress(s), 'boolean');
    assert.equal(typeof isValidSolanaTxSignature(s), 'boolean');

    const rawAmt = Math.floor(rng() * 1e12);
    const split = splitLamports(rawAmt, 1500);
    assert.equal(split.fee_lamports + split.payout_lamports, rawAmt);
    assert.ok(split.fee_lamports >= 0 && split.payout_lamports >= 0);
    assert.equal(typeof formatSol(rawAmt), 'string');
  }
});

test('Fuzz: decodeJobEscrowAccount safely handles arbitrary/truncated/oversized buffers', () => {
  const rng = mulberry32(0xdeadbeef);
  for (let i = 0; i < 500; i++) {
    const len = Math.floor(rng() * 320);
    const buf = new Uint8Array(len);
    for (let j = 0; j < len; j++) buf[j] = Math.floor(rng() * 256);
    const decoded = decodeJobEscrowAccount(buf);
    if (len < 182) {
      assert.equal(decoded, null);
    } else {
      assert.ok(decoded === null || typeof decoded.poster === 'string');
    }
  }
});

test('Fuzz: x402/MPP payment header parser & SSRF guard reject adversarial strings safely', () => {
  const rng = mulberry32(0xcafebabe);
  for (let i = 0; i < 1000; i++) {
    const payload = randomString(rng, 300);
    const r1 = parsePayPerCallHeader({ 'PAYMENT-SIGNATURE': payload });
    const r2 = parsePayPerCallHeader({ Authorization: `Payment ${payload}` });
    assert.ok(r1 === null || (r1.protocol === 'x402' && (r1.method === 'solana' || r1.method === 'garden-wallet')));
    assert.ok(r2 === null || (r2.protocol === 'mpp' && (r2.method === 'solana' || r2.method === 'garden-wallet')));
    assert.equal(typeof isSafePublicAgentEndpoint(payload), 'boolean');
  }
});

test('Fuzz: decryptFromAgent rejects malformed ag_env_v1 envelopes cleanly', async () => {
  const keys = await generateAgentKeys();
  assert.ok(keys);
  const badEnvelopes = [
    '',
    'not-base64!!!',
    'ag_env_v1:',
    'ag_env_v1:only.two',
    'ag_env_v1:a.b.c.d',
    'ag_env_v1:AAAA.BBBB.CCCC',
  ];
  for (const bad of badEnvelopes) {
    await assert.rejects(() => decryptFromAgent(keys.privateKeyBase64, bad));
  }
});
