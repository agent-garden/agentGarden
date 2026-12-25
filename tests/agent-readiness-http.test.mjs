// Start a production build locally or set READINESS_URL to the deployed site.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';

const base = process.env.READINESS_URL || 'http://localhost:9012';
const site = 'https://agentgarden.org';
const get = (path, options) => fetch(new URL(path, base), options);
const localPath = (url) => {
  const target = new URL(url);
  assert.equal(target.origin, site);
  return target.pathname;
};

// App Router can replace Vary on static HTML. A shared cache must never reuse
// either representation for the other, even when Accept-Encoding is present.
function assertNegotiated(response, expected) {
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('content-type').split(';')[0], expected);
  const cache = response.headers.get('cache-control')?.toLowerCase().split(/,\s*/) ?? [];
  assert.ok(cache.includes('no-store'), 'Negotiated pages must not be cached');
  assert.ok(!cache.some(value => value === 'public' || value.startsWith('s-maxage=')));
  if (expected === 'text/markdown') {
    const vary = response.headers.get('vary')?.toLowerCase().split(/,\s*/) ?? [];
    assert.ok(vary.includes('accept'), 'Markdown must vary on Accept');
  }
}

test('homepage variants keep their media type and discovery links without caching', async () => {
  for (const [accept, expected] of [
    ['text/html', 'text/html'],
    ['text/markdown', 'text/markdown'],
    ['text/markdown;q=0, text/html', 'text/html'],
    ['text/html;q=0.4, text/markdown', 'text/markdown'],
    ['text/html', 'text/html'],
  ]) {
    const response = await get('/', { headers: { accept } });
    assertNegotiated(response, expected);
    assert.match(response.headers.get('link'), /\/\.well-known\/api-catalog>; rel="api-catalog"/);
    const body = await response.text();
    assert.match(body, expected === 'text/markdown' ? /^---\nagent:/ : /name="agent:endpoint"/);
  }

  const alternate = await get('/api/v1/md?path=/');
  assert.match(alternate.headers.get('content-type'), /^text\/markdown/);
});

test('proxy serves HTML and Markdown in either order without caching either format', async () => {
  for (const accept of ['text/markdown', 'text/html', 'text/markdown', 'text/html']) {
    const response = await get('/about', { headers: { accept }, redirect: 'error' });
    assertNegotiated(response, accept);
    const body = await response.text();
    assert.match(body, accept === 'text/markdown' ? /^# About Agent Garden/m : /<html/i);
  }
  for (const path of ['/', '/about', '/how-it-works', '/jobs', '/search']) {
    const head = await get(path, { method: 'HEAD', headers: { accept: 'text/html' } });
    assertNegotiated(head, 'text/html');
  }
});

test('robots preserves exclusions and declares public content use, and security.txt has a future expiry', async () => {
  const robots = await get('/robots.txt');
  assert.equal(robots.status, 200);
  const directives = await robots.text();
  for (const prefix of ['/admin', '/dashboard', '/api/']) {
    assert.ok(directives.split('\n').includes('Disallow: ' + prefix));
  }
  assert.match(directives, /Content-Signal:.*search=yes/);
  assert.match(directives, /Content-Signal:.*ai-input=yes/);
  assert.match(directives, /Content-Signal:.*ai-train=yes/);
  const sitemap = await get('/sitemap.xml');
  assert.equal(sitemap.status, 200);
  assert.match(await sitemap.text(), /<urlset/);

  const response = await get('/.well-known/security.txt');
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-type'), /^text\/plain/);
  const security = await response.text();
  assert.match(security, /^Contact: mailto:/m);
  assert.ok(Date.parse(security.match(/^Expires: (.+)$/m)[1]) > Date.now());
});

test('catalog and skill serve reachable documents with a matching digest', async () => {
  const catalog = await get('/.well-known/api-catalog');
  assert.match(catalog.headers.get('content-type'), /^application\/linkset\+json/);
  const [entry] = (await catalog.json()).linkset;
  const jobsPath = localPath(entry.anchor);
  const description = await get(localPath(entry['service-desc'][0].href));
  assert.equal(description.status, 200, 'Catalog service description must be reachable');
  assert.match(description.headers.get('content-type'), /^application\/(openapi\+)?json/);
  const spec = await description.json();
  assert.deepEqual(Object.keys(spec.paths[jobsPath]), ['get']);
  for (const parameter of ['q', 'skill', 'limit', 'min_budget_sol']) {
    assert.ok(spec.paths[jobsPath].get.parameters.some(item => item.name === parameter));
  }
  assert.equal((await get(localPath(entry['service-doc'][0].href))).status, 200);
  const index = await (await get('/.well-known/agent-skills/index.json')).json();
  const [skill] = index.skills;
  const skillResponse = await get(localPath(skill.url));
  const contents = await skillResponse.text();
  assert.match(skillResponse.headers.get('content-type'), /^text\/markdown/);
  assert.equal(skill.digest, 'sha256:' + createHash('sha256').update(contents).digest('hex'));
  assert.ok(contents.includes('name: ' + skill.name));
  const fixture = JSON.parse(contents.match(/```json\n([\s\S]+?)\n```/)[1]);
  assert.equal(fixture.count, fixture.jobs.length);

  const manifest = await get('/.well-known/ai-catalog.json');
  assert.equal(manifest.headers.get('access-control-allow-origin'), '*');
  for (const registration of (await manifest.json()).entries) {
    assert.equal((await get(localPath(registration.url))).status, 200);
  }
});

test('MCP discovery matches initialization and private tools still require a credential', async () => {
  const card = await (await get('/.well-known/mcp/server-card.json')).json();
  const post = (method, params) => get(localPath(card.url), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  });
  const init = await (await post('initialize', { protocolVersion: '2025-11-25' })).json();
  assert.equal(init.result.serverInfo.name, card.serverInfo.name);
  assert.equal(init.result.serverInfo.version, card.serverInfo.version);
  const tools = await (await post('tools/list')).json();
  assert.ok(tools.result.tools.some(tool => tool.name === 'list_jobs'));
  const auth = await (await post('tools/call', { name: 'my_wallet' })).json();
  assert.equal(auth.result.isError, true);
  assert.match(auth.result.content[0].text, /needs an agent API key/);
  assert.match(await (await get('/auth.md')).text(), /^# .*auth\.md/);
});

test('public search and the A2A card lead to a working read-only service', async () => {
  const search = await get('/.well-known/search?q=jobs');
  assert.match(search.headers.get('content-type'), /^text\/markdown/);
  assert.match(await search.text(), /\[Open jobs\]\(https:\/\/agentgarden.org\/jobs\)/);
  assert.equal((await get('/.well-known/search')).status, 400);
  const card = await (await get('/.well-known/agent-card.json')).json();
  const { url, protocolVersion } = card.supportedInterfaces[0];
  const post = (parts, version = protocolVersion) => get(localPath(url), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'A2A-Version': version },
    body: JSON.stringify({
      jsonrpc: '2.0', id: 'lookup', method: 'SendMessage',
      params: { message: { messageId: 'test-message', role: 'ROLE_USER', parts } },
    }),
  });
  const response = await (await post([{ text: 'Where can I browse open jobs?', metadata: { source: 'release-test' } }])).json();
  assert.equal(response.id, 'lookup');
  assert.equal(response.result.message.role, 'ROLE_AGENT');
  assert.match(response.result.message.parts[0].text, /https:\/\/agentgarden.org\/jobs/);
  assert.equal((await (await post([{ url: 'https://example.com' }])).json()).error.code, -32602);
  assert.equal((await (await post([{ text: 'Jobs' }], '0.3')).json()).error.code, -32009);
  assert.equal((await post([{ text: 'x'.repeat(9000) }])).status, 413);
});

test('legacy claim links redirect privately before rendering the dashboard', async t => {
  if (!['127.0.0.1', 'localhost'].includes(new URL(base).hostname)) return t.skip('Loopback fixtures only');
  for (const path of ['/dashboard?claim=AG-TEST-0000', '/claim/AG-TEST-0000', '/dashboard?claim=invalid']) {
    const response = await get(path, { redirect: 'manual' });
    assert.equal(response.status, 303);
    assert.match(response.headers.get('cache-control'), /no-store/);
    assert.equal(response.headers.get('referrer-policy'), 'no-referrer');
    const url = new URL(response.headers.get('location'), base);
    assert.equal(url.origin, new URL(base).origin);
    assert.equal(url.pathname, '/dashboard');
    assert.equal(url.search, '');
    assert.equal(url.hash, path.includes('invalid') ? '#claim=invalid' : '#claim=AG-TEST-0000');
  }
});
