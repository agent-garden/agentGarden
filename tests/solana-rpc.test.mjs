// Exercise the actual routes and SDK with synthetic credentials and no network.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire, registerHooks } from 'node:module';
import { readFileSync } from 'node:fs';
import ts from 'typescript';

const src = new URL('../src/', import.meta.url);
const require = createRequire(import.meta.url);
registerHooks({
  resolve(name, context, next) {
    if (name.startsWith('@/')) return { shortCircuit: true, url: new URL(name.slice(2) + '.ts', src).href };
    if (name === 'server-only') return next(name, { ...context, conditions: ['react-server'] });
    return next(name, context);
  },
  load(url, context, next) {
    if (!url.startsWith(src.href) || !url.endsWith('.ts')) return next(url, context);
    const source = url.endsWith('/lib/search-guard.ts')
      ? 'exports.enforceIpRateLimit = async () => {}; exports.SearchRateLimitError = class extends Error {};'
      : ts.transpileModule(readFileSync(new URL(url), 'utf8'), {
          compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
        }).outputText;
    return { shortCircuit: true, format: 'commonjs', source };
  },
});

const host = 'mainnet.helius-rpc.com';
const browser = 'https://' + host + '/?api-key=browser-fixture';
const backend = 'https://' + host + '/?api-key=server-fixture';
const publicRpc = 'https://api.mainnet-beta.solana.com/';
Object.assign(process.env, {
  NEXT_PUBLIC_SITE_URL: 'https://agentgarden.org',
  NEXT_PUBLIC_SOLANA_CLUSTER: 'mainnet-beta',
  NEXT_PUBLIC_SOLANA_PROGRAM_ID: '',
  NEXT_PUBLIC_SOLANA_RPC_URL: '',
  NEXT_PUBLIC_SOLANA_WS_URL: browser.replace('https:', 'wss:'),
  SOLANA_RPC_URL: backend,
});
const { POST } = require('@/app/api/v1/solana/rpc/route');
const { GET } = require('@/app/api/v1/solana/config/route');
const { getSolanaConnection } = require('@/lib/solana-server');
const { getBrowserRpcUrl } = require('@/lib/solana-rpc');
const call = method => ({ jsonrpc: '2.0', id: 1, method, params: [] });
const post = body => POST(new Request('https://agentgarden.org/api/v1/solana/rpc', {
  method: 'POST', body: JSON.stringify(body),
}));

test('public config exposes the proxy, no keys, and no escrow ID', async () => {
  const config = await (await GET()).json();
  assert.equal(config.rpc_url, 'https://agentgarden.org/api/v1/solana/rpc');
  assert.doesNotMatch(JSON.stringify(config), /api-key|server-fixture|browser-fixture/);
  assert.equal(config.smart_contract_configured, false);
  assert.equal(config.program_id, null);
});

test('website and server reads use distinct endpoints and reject redirects', async t => {
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    calls.push([String(url), init.redirect, new Headers(init.headers).get('origin')]);
    return Response.json({ jsonrpc: '2.0', id: JSON.parse(init.body).id, result: 'ok' });
  });
  assert.equal((await (await post(call('getGenesisHash'))).json()).result, 'ok');
  assert.equal(await getSolanaConnection().getGenesisHash(), 'ok');
  assert.deepEqual(calls, [
    [browser, 'error', 'https://agentgarden.org'],
    [backend, 'error', 'https://agentgarden.org'],
  ]);
});

test('a public read may fall back on 403 without consuming the private key', async t => {
  const calls = [];
  t.mock.method(globalThis, 'fetch', async url => {
    calls.push(String(url));
    return calls.length === 1 ? new Response('Forbidden', { status: 403 }) : Response.json({ result: 123 });
  });
  assert.equal((await (await post(call('getSlot'))).json()).result, 123);
  assert.deepEqual(calls, [browser, publicRpc]);
});

test('signed payloads, simulations and mixed batches never move to a second endpoint', async t => {
  const calls = [];
  t.mock.method(globalThis, 'fetch', async url => {
    calls.push(String(url));
    return new Response('sensitive upstream text', { status: 403 });
  });
  for (const body of [call('sendTransaction'), call('simulateTransaction'), [call('getSlot'), call('sendTransaction')]]) {
    const res = await post(body);
    assert.equal(res.ok, false);
    assert.doesNotMatch(await res.text(), /sensitive upstream text/);
  }
  assert.deepEqual(calls, [browser, browser, browser]);
});

test('server errors cannot expose the private URL or retry with the website key', async t => {
  const fetch = t.mock.method(globalThis, 'fetch', async () => new Response(backend, { status: 403 }));
  const safe = error => !String(error).includes('server-fixture');
  await assert.rejects(getSolanaConnection().getGenesisHash(), safe);
  fetch.mock.mockImplementation(async () => { throw new Error(backend); });
  await assert.rejects(getSolanaConnection().getGenesisHash(), safe);
  fetch.mock.mockImplementation(async (_, init) => Response.json({
    jsonrpc: '2.0', id: JSON.parse(init.body).id, error: { code: -32603, message: backend, data: backend },
  }));
  await assert.rejects(getSolanaConnection().getGenesisHash(), safe);
  assert.equal(fetch.mock.callCount(), 3);
});

test('unsupported hosts and clusters cannot redirect browser requests to the private endpoint', () => {
  const orig = process.env.NEXT_PUBLIC_SOLANA_WS_URL;
  try {
    for (const url of ['', orig.replace(host, host + '.invalid'), orig.replace('wss:', 'ws:'), 'broken']) {
      process.env.NEXT_PUBLIC_SOLANA_WS_URL = url;
      assert.equal(getBrowserRpcUrl(), publicRpc);
    }
    process.env.NEXT_PUBLIC_SOLANA_WS_URL = orig;
    process.env.NEXT_PUBLIC_SOLANA_CLUSTER = 'devnet';
    assert.equal(getBrowserRpcUrl(), 'https://api.devnet.solana.com');
  } finally {
    process.env.NEXT_PUBLIC_SOLANA_CLUSTER = 'mainnet-beta';
    process.env.NEXT_PUBLIC_SOLANA_WS_URL = orig;
  }
});
