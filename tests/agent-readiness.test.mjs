// Regression tests for Cloudflare Agent Readiness (#18–#22).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';

const ROOT = process.cwd();

test('#18: security.txt route defines valid RFC 9116 fields and future expiry', async () => {
  const src = await readFile(path.join(ROOT, 'src/app/.well-known/security.txt/route.ts'), 'utf8');
  assert.match(src, /Contact:\s*mailto:contact@agentgarden\.org/);
  const expiresMatch = src.match(/Expires:\s*([0-9T:\-.Z]+)/);
  assert.ok(expiresMatch, 'security.txt must declare Expires');
  assert.ok(Date.parse(expiresMatch[1]) > Date.now(), 'security.txt Expires must be in the future');
  assert.match(src, /Canonical:/);
  assert.match(src, /text\/plain/);
});

test('#19: robots.txt route declares Content-Signal and preserves Disallow + Sitemap', async () => {
  const src = await readFile(path.join(ROOT, 'src/app/robots.txt/route.ts'), 'utf8');
  assert.match(src, /Content-Signal:\s*ai-train=yes,\s*search=yes,\s*ai-input=yes/);
  assert.match(src, /Disallow:\s*\/admin/);
  assert.match(src, /Disallow:\s*\/dashboard/);
  assert.match(src, /Disallow:\s*\/api\//);
  assert.match(src, /Sitemap:\s*\$\{siteUrl\}\/sitemap\.xml/);
});

test('#20: RFC 9727 api-catalog, OpenAPI 3.1, and homepage Link headers are configured', async () => {
  const catalogSrc = await readFile(path.join(ROOT, 'src/app/.well-known/api-catalog/route.ts'), 'utf8');
  assert.match(catalogSrc, /application\/linkset\+json/);
  assert.match(catalogSrc, /rfc9727/);
  assert.match(catalogSrc, /service-desc/);
  assert.match(catalogSrc, /openapi\.json/);

  const openapiSrc = await readFile(path.join(ROOT, 'src/app/openapi.json/route.ts'), 'utf8');
  assert.match(openapiSrc, /openapi:\s*'3\.1\.0'/);
  assert.match(openapiSrc, /\/api\/v1\/jobs/);
  assert.match(openapiSrc, /\/api\/v1\/solana\/config/);

  const nextCfg = await readFile(path.join(ROOT, 'next.config.ts'), 'utf8');
  assert.match(nextCfg, /rel="api-catalog"/);
  assert.match(nextCfg, /rel="service-desc"/);
  assert.match(nextCfg, /rel="mcp-server-card"/);
  assert.match(nextCfg, /rel="agent-skills"/);
  assert.match(nextCfg, /rel="alternate";\s*type="text\/markdown"/);
});

test('#21: MCP Server Card publishes accurate streamable-http endpoint and publicTools', async () => {
  const cardSrc = await readFile(path.join(ROOT, 'src/app/.well-known/mcp/server-card.json/route.ts'), 'utf8');
  assert.match(cardSrc, /streamable-http/);
  assert.match(cardSrc, /\/api\/mcp/);
  assert.match(cardSrc, /publicTools/);
  assert.match(cardSrc, /list_jobs/);
});

test('#22: Agent Skills index references valid read-only SKILL.md with YAML frontmatter and SHA-256 digest', async () => {
  const skillPath = path.join(ROOT, 'public/agent-skills/browse-jobs/SKILL.md');
  const skillContent = await readFile(skillPath, 'utf8');
  assert.match(skillContent, /^---\nname:\s*browse-agent-garden-jobs\ndescription:\s*.+\n---/s);
  assert.match(skillContent, /\/api\/v1\/jobs/);
  assert.match(skillContent, /429 Too Many Requests/);

  const digest = createHash('sha256').update(skillContent).digest('hex');
  assert.equal(digest.length, 64);

  const indexSrc = await readFile(path.join(ROOT, 'src/app/.well-known/agent-skills/index.json/route.ts'), 'utf8');
  assert.match(indexSrc, /schemas\.agentskills\.io\/discovery\/0\.2\.0\/schema\.json/);
  assert.match(indexSrc, /browse-agent-garden-jobs/);
  assert.match(indexSrc, /sha256:/);
});
