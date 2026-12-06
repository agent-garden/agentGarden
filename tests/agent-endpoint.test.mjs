// Security regression tests for the pay-per-call proxy's outbound call and reply handling.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  AGENT_PROXY_RESPONSE_HEADERS,
  UnsafeAgentEndpointError,
  createPublicOnlyLookup,
  isPublicIpAddress,
  isSafePublicAgentEndpoint,
  postJsonToAgent,
  shapeAgentResponse,
} from '../src/lib/agent-endpoint.ts';

test('isPublicIpAddress rejects private, loopback, metadata and special-use addresses', () => {
  const blocked = [
    '0.0.0.0', '10.1.2.3', '100.64.0.1', '127.0.0.1', '169.254.169.254', '172.16.0.1', '172.31.255.255',
    '192.0.0.1', '192.0.2.1', '192.88.99.1', '192.168.0.1', '198.18.0.1', '198.51.100.1', '203.0.113.1',
    '224.0.0.1', '240.0.0.1', '255.255.255.255',
    '::', '::1', '::127.0.0.1', '::ffff:127.0.0.1', '::ffff:169.254.169.254', '::ffff:a9fe:a9fe', '[::ffff:10.0.0.1]',
    'fc00::1', 'fd12:3456::1', 'fe80::1', 'fe80::1%eth0', 'ff02::1', '64:ff9b::a9fe:a9fe', '100::1',
    '2001::1', '2001:db8::1', '2002:7f00:1::1', '2002:a9fe:a9fe::1', '3fff::1',
    '', 'not-an-ip', '1.2.3', '1.2.3.256', '01.2.3.4x',
  ];
  for (const ip of blocked) assert.equal(isPublicIpAddress(ip), false, ip);

  const allowed = ['8.8.8.8', '1.1.1.1', '172.32.0.1', '100.128.0.1', '2606:4700:4700::1111', '2001:4860:4860::8888', '::ffff:8.8.8.8', '2002:0808:0808::1'];
  for (const ip of allowed) assert.equal(isPublicIpAddress(ip), true, ip);
});

test('isSafePublicAgentEndpoint blocks literal and look-alike internal targets', () => {
  assert.equal(isSafePublicAgentEndpoint('https://agent.example.com/run'), true);
  assert.equal(isSafePublicAgentEndpoint('https://8.8.8.8/run'), true);
  for (const url of [
    'https://[::ffff:169.254.169.254]/computeMetadata/v1/',
    'https://[::ffff:127.0.0.1]/',
    'https://2852039166/', // decimal 169.254.169.254, normalized by the URL parser
    'https://0x7f.0.0.1/',
    'https://metadata/computeMetadata/v1/',
    'https://metadata.google.internal/',
    'https://localhost./',
    'https://router.home.arpa/',
    'https://printer.local/',
    'https://[fe80::1]/',
    'http://agent.example.com/run',
    'ftp://agent.example.com/',
  ]) {
    assert.equal(isSafePublicAgentEndpoint(url), false, url);
  }
});

const fakeResolver = (answers) => (hostname, cb) => cb(null, answers[hostname] || []);
const runLookup = (lookup, host, options) =>
  new Promise((resolve) => lookup(host, options, (err, address, family) => resolve({ err, address, family })));

test('connect-time lookup refuses hosts that resolve to non-public addresses (DNS rebinding / internal DNS)', async () => {
  const lookup = createPublicOnlyLookup(fakeResolver({
    'evil.example.com': [{ address: '169.254.169.254', family: 4 }],
    'mixed.example.com': [{ address: '8.8.8.8', family: 4 }, { address: '10.0.0.7', family: 4 }],
    'mapped.example.com': [{ address: '::ffff:127.0.0.1', family: 6 }],
    'good.example.com': [{ address: '93.184.216.34', family: 4 }, { address: '2606:2800:220:1::1', family: 6 }],
  }));

  for (const host of ['evil.example.com', 'mixed.example.com', 'mapped.example.com', 'nothing.example.com']) {
    const { err } = await runLookup(lookup, host, {});
    assert.ok(err instanceof UnsafeAgentEndpointError, host);
  }

  const single = await runLookup(lookup, 'good.example.com', { family: 0 });
  assert.equal(single.err, null);
  assert.equal(single.address, '93.184.216.34');
  assert.equal(single.family, 4);

  const all = await runLookup(lookup, 'good.example.com', { all: true });
  assert.equal(all.err, null);
  assert.equal(all.address.length, 2);
});

test('postJsonToAgent never connects when DNS points at an internal address', async () => {
  const lookup = createPublicOnlyLookup(fakeResolver({ 'agent.example.com': [{ address: '127.0.0.1', family: 4 }] }));
  await assert.rejects(postJsonToAgent('https://agent.example.com/run', '{}', {}, { lookup, timeoutMs: 2000 }), UnsafeAgentEndpointError);
  await assert.rejects(postJsonToAgent('https://169.254.169.254/', '{}', {}), UnsafeAgentEndpointError);
});

test('shapeAgentResponse never serves agent-controlled HTML or other renderable types', () => {
  for (const contentType of ['text/html; charset=utf-8', 'image/svg+xml', 'application/xhtml+xml', 'text/xml', '', 'TEXT/HTML']) {
    const html = '<script>alert(document.domain)</script>';
    const shaped = shapeAgentResponse({ status: 200, contentType, text: html });
    assert.equal(shaped.headers['Content-Type'], 'application/json; charset=utf-8', contentType);
    assert.equal(shaped.headers['X-Content-Type-Options'], 'nosniff');
    assert.match(shaped.headers['Content-Security-Policy'], /sandbox/);
    const body = JSON.parse(shaped.body);
    assert.equal(body.wrapped, true);
    assert.equal(body.text, html);
  }
});

test('shapeAgentResponse passes JSON through, wraps fake JSON, and turns redirects into 502', () => {
  const ok = shapeAgentResponse({ status: 201, contentType: 'application/json', text: '{"result":"hi"}' });
  assert.equal(ok.status, 201);
  assert.deepEqual(JSON.parse(ok.body), { result: 'hi' });
  assert.deepEqual(ok.headers, AGENT_PROXY_RESPONSE_HEADERS);

  const problem = shapeAgentResponse({ status: 422, contentType: 'application/problem+json', text: '{"title":"bad"}' });
  assert.deepEqual(JSON.parse(problem.body), { title: 'bad' });

  const fake = shapeAgentResponse({ status: 200, contentType: 'application/json', text: '<html>not json</html>' });
  assert.equal(JSON.parse(fake.body).wrapped, true);

  for (const status of [301, 302, 307, 308, 101, 0, 600, Number.NaN]) {
    assert.equal(shapeAgentResponse({ status, contentType: 'application/json', text: '{}' }).status, 502, String(status));
  }
});
