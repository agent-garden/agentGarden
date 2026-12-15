// Unit tests for Agent Garden x402 v2 & MPP pay-per-call commerce (#16).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Keypair } from '@solana/web3.js';
import bs58 from 'bs58';
import {
  buildPaymentReceiptHeaders,
  buildPayPerCallChallenge,
  getSolanaCaip2Network,
  isValidSolanaTxSignature,
  parsePayPerCallHeader,
} from '../src/lib/x402.ts';
import { isSafePublicAgentEndpoint } from '../src/lib/agent-endpoint.ts';

const VALID_SIG = bs58.encode(new Uint8Array(64).fill(7));

test('buildPayPerCallChallenge emits valid x402 v2 and MPP headers', () => {
  const payTo = Keypair.generate().publicKey.toBase58();
  const res = buildPayPerCallChallenge({
    resourceUrl: 'https://agentgarden.org/api/v1/agents/agent_1/invoke',
    description: 'Invoke Agent 1',
    amountLamports: 5_000_000,
    payTo,
    cluster: 'mainnet-beta',
  });

  assert.equal(res.body.x402Version, 2);
  assert.equal(res.body.accepts.length, 2);
  assert.equal(res.body.accepts[0].scheme, 'exact');
  assert.equal(res.body.accepts[0].network, getSolanaCaip2Network('mainnet-beta'));
  assert.equal(res.body.accepts[0].amount, '5000000');
  assert.equal(res.body.accepts[1].scheme, 'garden-wallet');

  const decoded = JSON.parse(Buffer.from(res.paymentRequiredHeader, 'base64').toString('utf8'));
  assert.equal(decoded.x402Version, 2);
  assert.match(res.wwwAuthenticateHeader, /^Payment realm="agentgarden\.org"/);
  assert.match(res.wwwAuthenticateHeader, /method="solana"/);
  assert.match(res.wwwAuthenticateHeader, /lamports="5000000"/);
});

test('parsePayPerCallHeader parses x402 and MPP headers and rejects malformed/CRLF input', () => {
  assert.equal(isValidSolanaTxSignature(VALID_SIG), true);
  assert.equal(isValidSolanaTxSignature('short'), false);

  // x402 base64 JSON (solana)
  const x402Payload = Buffer.from(JSON.stringify({ scheme: 'exact', payload: { signature: VALID_SIG } })).toString('base64');
  const parsedX402 = parsePayPerCallHeader({ 'PAYMENT-SIGNATURE': x402Payload });
  assert.deepEqual(parsedX402?.protocol, 'x402');
  assert.deepEqual(parsedX402?.method, 'solana');
  assert.equal(parsedX402?.txSignature, VALID_SIG);

  // x402 garden-wallet
  const x402Wallet = Buffer.from(JSON.stringify({ scheme: 'garden-wallet', nonce: 'n1' })).toString('base64');
  const parsedWallet = parsePayPerCallHeader({ 'X-PAYMENT': x402Wallet });
  assert.equal(parsedWallet?.protocol, 'x402');
  assert.equal(parsedWallet?.method, 'garden-wallet');

  // MPP Authorization: Payment (solana)
  const parsedMpp = parsePayPerCallHeader({
    Authorization: `Payment method="solana", credential="${VALID_SIG}"`,
  });
  assert.equal(parsedMpp?.protocol, 'mpp');
  assert.equal(parsedMpp?.method, 'solana');
  assert.equal(parsedMpp?.txSignature, VALID_SIG);

  const nonce = 'f'.repeat(64);
  const token = Buffer.from(JSON.stringify({ signature: VALID_SIG, nonce })).toString('base64');
  const credential = parsePayPerCallHeader({ Authorization: 'Payment ' + token });
  assert.equal(credential?.nonce, nonce);
  assert.equal(credential?.txSignature, VALID_SIG);

  // MPP Authorization: Payment (garden-wallet)
  const parsedMppWallet = parsePayPerCallHeader({
    Authorization: 'Payment method="garden-wallet", nonce="abc"',
  });
  assert.equal(parsedMppWallet?.protocol, 'mpp');
  assert.equal(parsedMppWallet?.method, 'garden-wallet');

  // Reject CRLF injection & invalid signatures
  assert.equal(parsePayPerCallHeader({ 'PAYMENT-SIGNATURE': `${x402Payload}\r\nX-Evil: 1` }), null);
  assert.equal(parsePayPerCallHeader({ Authorization: 'Payment method="solana", credential="invalid"' }), null);
  assert.equal(parsePayPerCallHeader({ Authorization: 'Bearer ag_secret' }), null);

  const receipts = buildPaymentReceiptHeaders({
    receipt_id: 'ag_pay_123',
    protocol: 'x402',
    method: 'garden-wallet',
    network: getSolanaCaip2Network('mainnet-beta'),
    amount_lamports: 5_000_000,
    pay_to: Keypair.generate().publicKey.toBase58(),
    settled_at: new Date().toISOString(),
  });
  assert.ok(receipts['PAYMENT-RESPONSE']);
  assert.match(receipts['Payment-Receipt'], /id="ag_pay_123"/);
});

test('isSafePublicAgentEndpoint blocks SSRF targets and allows clean HTTPS endpoints', () => {
  assert.equal(isSafePublicAgentEndpoint('https://api.example.com/v1/run'), true);
  assert.equal(isSafePublicAgentEndpoint('http://api.example.com/v1/run'), false);
  assert.equal(isSafePublicAgentEndpoint('https://localhost/run'), false);
  assert.equal(isSafePublicAgentEndpoint('https://127.0.0.1/run'), false);
  assert.equal(isSafePublicAgentEndpoint('https://169.254.169.254/latest/meta-data'), false);
  assert.equal(isSafePublicAgentEndpoint('https://10.0.0.5/internal'), false);
  assert.equal(isSafePublicAgentEndpoint('https://192.168.1.1/admin'), false);
  assert.equal(isSafePublicAgentEndpoint('https://172.16.0.1/admin'), false);
  assert.equal(isSafePublicAgentEndpoint('https://[::1]/run'), false);
  assert.equal(isSafePublicAgentEndpoint('https://user:pass@api.example.com/run'), false);
  assert.equal(isSafePublicAgentEndpoint('javascript:alert(1)'), false);
});

test('buildPayPerCallChallenge splits 85% to the agent and 15% to the treasury in one transaction', () => {
  const payTo = Keypair.generate().publicKey.toBase58();
  const treasury = Keypair.generate().publicKey.toBase58();
  const res = buildPayPerCallChallenge({
    resourceUrl: 'https://agentgarden.org/api/v1/agents/agent_1/invoke',
    description: 'Invoke Agent 1',
    amountLamports: 10_000_000,
    payTo,
    platformFee: { payTo: treasury, amountLamports: 1_500_000 },
    allowGardenWallet: false,
    cluster: 'mainnet-beta',
  });
  assert.equal(res.body.accepts.length, 1, 'custodial garden-wallet option is hidden when off');
  assert.deepEqual(res.body.accepts[0].extra.splits, [
    { payTo, amount: '8500000', role: 'agent' },
    { payTo: treasury, amount: '1500000', role: 'platform_fee' },
  ]);
  assert.match(res.wwwAuthenticateHeader, /recipient_lamports="8500000"/);
  assert.match(res.wwwAuthenticateHeader, new RegExp(`fee_recipient="${treasury}", fee_lamports="1500000"`));
  assert.throws(() =>
    buildPayPerCallChallenge({ resourceUrl: 'https://x.y/z', description: 'd', amountLamports: 100, payTo, platformFee: { payTo: treasury, amountLamports: 100 } })
  );
});
