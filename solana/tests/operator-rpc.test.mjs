import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { activeRpcVersion, verifyBackendRead, verifyRpc } from '../scripts/check-rpc.mjs';
import { checkUploadRpc, operatorConnection } from '../scripts/operator-rpc.mjs';

const endpoint = 'https://mainnet.helius-rpc.com/?api-key=synthetic';
const mainnet = '5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d';
const direct = () => operatorConnection(endpoint, 'mainnet-beta', { dedicated: true });

test('operator uses the approved site origin on direct provider requests', async t => {
  const requests = [];
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    const request = JSON.parse(init.body);
    requests.push({ url, init, request });
    return Response.json({ jsonrpc: '2.0', id: request.id, result: mainnet });
  });
  assert.equal(await direct().getGenesisHash(), mainnet);
  assert.equal(requests.length, 1);
  const [{ url, init, request }] = requests;
  assert.equal(url, endpoint);
  assert.equal(init.redirect, 'error');
  assert.equal(init.headers.Origin, 'https://agentgarden.org');
  assert.equal(init.headers.Referer, 'https://agentgarden.org/');
  assert.equal(request.method, 'getGenesisHash');
});

test('403 stops after one request and does not expose the URL or upstream error', async t => {
  const fetch = t.mock.method(globalThis, 'fetch', async () => new Response(endpoint, { status: 403 }));
  await assert.rejects(verifyRpc(endpoint), { message: 'Dedicated RPC returned HTTP 403.' });
  assert.equal(fetch.mock.callCount(), 1);
});

test('transport errors cannot echo the key and never select a fallback', async t => {
  const fetch = t.mock.method(globalThis, 'fetch', async () => { throw new Error(endpoint); });
  await assert.rejects(verifyRpc(endpoint), { message: 'Dedicated RPC request failed.' });
  assert.equal(fetch.mock.callCount(), 1);
});

test('dedicated check rejects public, lookalike and malformed URLs before network access', async t => {
  const fetch = t.mock.method(globalThis, 'fetch', async () => { throw new Error('Unexpected fetch'); });
  for (const bad of [
    'https://api.mainnet-beta.solana.com', 'https://agentgarden.org/api/v1/solana/rpc',
    'https://mainnet.helius-rpc.com', endpoint + '&api-key=duplicate',
    endpoint.replace('.com', '.com.invalid'), endpoint.replace('https:', 'http:'),
    endpoint.replace('://', '://user@'), 'broken key=synthetic',
  ]) {
    await assert.rejects(verifyRpc(bad), /dedicated|HTTPS|Invalid Solana RPC/);
  }
  assert.equal(fetch.mock.callCount(), 0);
});

test('a wrong genesis stops before reading the deployment', async t => {
  const fetch = t.mock.method(globalThis, 'fetch', async (_, init) => Response.json({
    jsonrpc: '2.0', id: JSON.parse(init.body).id, result: 'EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG',
  }));
  await assert.rejects(verifyRpc(endpoint), /genesis hash/);
  assert.equal(fetch.mock.callCount(), 1);
});

test('the probe only reads genesis and finalized accounts and fails on absent program data', async t => {
  const requests = [];
  t.mock.method(globalThis, 'fetch', async (_, init) => {
    const req = JSON.parse(init.body);
    requests.push(req);
    const result = req.method === 'getGenesisHash' ? mainnet :
      { context: { slot: 123 }, value: [null, null, null] };
    return Response.json({ jsonrpc: '2.0', id: req.id, result });
  });
  await assert.rejects(verifyRpc(endpoint), /reviewed release/);
  assert.deepEqual(requests.map(r => r.method), ['getGenesisHash', 'getMultipleAccounts']);
  assert.equal(requests[1].params[0].length, 3);
  assert.equal(requests[1].params[1].commitment, 'finalized');
});

test('only the pinned HTTP secret from the expected production site and cluster is eligible', () => {
  const ref = { name: 'rpc-alias', key: '7' };
  const env = [
    { name: 'SOLANA_RPC_URL', valueFrom: { secretKeyRef: ref } },
    { name: 'NEXT_PUBLIC_SOLANA_CLUSTER', value: 'mainnet-beta' },
    { name: 'NEXT_PUBLIC_SITE_URL', value: 'https://agentgarden.org/' },
  ];
  const annotations = { 'run.googleapis.com/secrets': 'rpc-alias:projects/123/secrets/SOLANA_RPC_URL' };
  const revision = { metadata: { namespace: '123', annotations }, spec: { containers: [{ env }] } };
  assert.equal(activeRpcVersion(revision), '7');
  ref.key = 'latest';
  assert.throws(() => activeRpcVersion(revision), /pinned/);
  ref.key = '7';
  env[1].value = 'devnet';
  assert.throws(() => activeRpcVersion(revision), /cluster/);
  env[1].value = 'mainnet-beta';
  annotations['run.googleapis.com/secrets'] = 'rpc-alias:projects/456/secrets/SOLANA_RPC_URL';
  assert.throws(() => activeRpcVersion(revision), /pinned/);
  annotations['run.googleapis.com/secrets'] = 'rpc-alias:projects/123/secrets/NEXT_PUBLIC_SOLANA_WS_URL';
  assert.throws(() => activeRpcVersion(revision), /pinned/);
});

test('local validators keep their regular request headers', async t => {
  let headers;
  const server = createServer(async (req, res) => {
    headers = req.headers;
    let body = '';
    for await (const chunk of req) body += chunk;
    res.end(JSON.stringify({ jsonrpc: '2.0', id: JSON.parse(body).id, result: 'local' }));
  });
  t.after(() => { server.close(); server.closeAllConnections(); });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const local = operatorConnection('http://127.0.0.1:' + server.address().port, 'localnet');
  assert.equal(await local.getGenesisHash(), 'local');
  assert.equal(headers.origin, undefined);
  assert.equal(headers.referer, undefined);
});

test('the native uploader rejects the restricted provider and the browser proxy', () => {
  for (const url of [endpoint, 'https://MAINNET.helius-rpc.com:443?api-key=synthetic',
    'https://agentgarden.org/api/v1/solana/rpc']) {
    assert.throws(() => checkUploadRpc(url), /CLI-compatible/);
  }
  checkUploadRpc('https://api.mainnet-beta.solana.com');
  checkUploadRpc('http://127.0.0.1:8899');
});

test('backend verification sends only a fresh public GET and rejects cached or failed lookups', async t => {
  let prior;
  const fetch = t.mock.method(globalThis, 'fetch', async (url, init) => {
    assert.equal(url.origin + url.pathname, 'https://agentgarden.org/api/v1/solana/tx');
    assert.equal(init.method, 'GET');
    assert.equal(init.redirect, 'error');
    assert.deepEqual([...url.searchParams.keys()].sort(), ['job_id', 'poster']);
    prior ??= { found: false, ...Object.fromEntries(url.searchParams) };
    return Response.json(prior);
  });
  await verifyBackendRead();
  await assert.rejects(verifyBackendRead(), /production account lookup/);
  fetch.mock.mockImplementation(async () => new Response(null, { status: 503 }));
  await assert.rejects(verifyBackendRead(), /production account lookup/);
});

const strategy = { signature: 'syntheticSignature', lastValidBlockHeight: 90, blockhash: 'example' };

test('dedicated confirmation waits for finality over HTTP and returns the on-chain error', async t => {
  const conn = direct();
  const error = { InstructionError: [1, 'InvalidArgument'] };
  const statuses = ['confirmed', 'finalized'];
  const fetch = t.mock.method(globalThis, 'fetch', async (_, init) => {
    const { method, params, id } = JSON.parse(init.body);
    assert.equal(method, 'getSignatureStatuses');
    assert.deepEqual(params, [[strategy.signature], { searchTransactionHistory: true }]);
    const value = [{ slot: 93, confirmations: null, err: error, confirmationStatus: statuses.shift() }];
    return Response.json({ jsonrpc: '2.0', id, result: { context: { slot: 99 }, value } });
  });
  const result = await conn.confirmTransaction(strategy, 'finalized');
  assert.deepEqual(result, { context: { slot: 99 }, value: { err: error } });
  assert.equal(fetch.mock.callCount(), 2);
});

test('operator setup accepts confirmed status and never opens a WebSocket', async t => {
  const conn = direct();
  t.mock.method(conn, 'getSignatureStatus', async () => ({
    context: { slot: 101 }, value: { confirmationStatus: 'confirmed', err: null },
  }));
  const result = await conn.confirmTransaction(strategy, 'confirmed');
  assert.equal(result.value.err, null);
});

test('expired or unreachable confirmation asks for a signature check without resubmitting', async t => {
  const conn = direct();
  const send = t.mock.method(conn, 'sendRawTransaction', async () => {});
  t.mock.method(conn, 'getBlockHeight', async () => 91);
  const read = t.mock.method(conn, 'getSignatureStatus', async () => ({ value: null }));
  await assert.rejects(conn.confirmTransaction(strategy), /Check signature syntheticSignature/);
  read.mock.mockImplementation(async () => { throw new Error(endpoint); });
  await assert.rejects(conn.confirmTransaction(strategy), /Check signature syntheticSignature/);
  assert.equal(send.mock.callCount(), 0);
});
