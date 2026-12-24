import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';
import ts from 'typescript';

// Run the client module with a fake DOM and SDK. No keys or network required.
const source = readFileSync(new URL('../src/firebase/app-check.ts', import.meta.url), 'utf8');
const { outputText } = ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
});
const enterprise = { ready: callback => callback(), render() {}, execute() {} };

function fixture({ origin = 'https://agentgarden.org', key = ' fixture ', fail = false } = {}) {
  const scripts = [], calls = [], warnings = [], imports = [];
  const window = origin ? { location: { origin } } : undefined;
  const exports = {};
  runInNewContext(outputText, {
    exports, window,
    process: { env: { NEXT_PUBLIC_FIREBASE_APP_CHECK_SITE_KEY: key } },
    document: {
      createElement: tag => ({ tag }),
      head: { appendChild: script => scripts.push(script) },
    },
    console: { warn: (...args) => warnings.push(args) },
    require(name) {
      imports.push(name);
      return {
        ReCaptchaEnterpriseProvider: class { constructor(siteKey) { this.siteKey = siteKey; } },
        initializeAppCheck(app, options) {
          if (fail) throw new Error('private error detail');
          calls.push([app, options.provider.siteKey, options.isTokenAutoRefreshEnabled]);
        },
      };
    },
  });
  return { start: exports.startAppCheckMonitoring, window, scripts, calls, warnings, imports };
}

test('no SDK or script for SSR, missing configuration, local or untrusted origins', async () => {
  for (const options of [
    { origin: null }, { key: null }, { key: '  ' }, { origin: 'http://localhost:9002' },
    { origin: 'http://agentgarden.org' }, { origin: 'https://agentgarden.org.example.com' },
    { origin: 'https://preview.agentgarden.org' }, { origin: 'https://agentgarden.org:9002' },
  ]) {
    const f = fixture(options);
    await f.start({});
    assert.deepEqual([f.imports, f.scripts, f.calls, f.warnings], [[], [], [], []]);
  }
});

test('waits for reCAPTCHA readiness, loads one script and initializes once per app', async () => {
  const f = fixture();
  const a = {}, b = {};
  const pending = Promise.all([f.start(a), f.start(a), f.start(b)]);
  assert.equal(f.scripts.length, 1);
  const [script] = f.scripts;
  assert.equal(script.tag, 'script');
  assert.equal(script.async, true);
  assert.equal(script.src, 'https://www.google.com/recaptcha/enterprise.js');
  let ready;
  f.window.grecaptcha = { enterprise: { ...enterprise, ready: callback => { ready = callback; } } };
  script.onload();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.calls.length, 0);
  ready();
  await pending;
  await f.start(a);
  assert.deepEqual(f.calls, [[a, 'fixture', true], [b, 'fixture', true]]);
  assert.equal(f.calls[0][0], a);
  assert.equal(f.calls[1][0], b);
  assert.deepEqual(f.warnings, []);
  assert.ok(f.imports.every(name => name === 'firebase/app-check'));
});

test('www reuses an already loaded provider', async () => {
  const f = fixture({ origin: 'https://www.agentgarden.org' });
  f.window.grecaptcha = { enterprise };
  await f.start({});
  assert.equal(f.scripts.length, 0);
  assert.equal(f.calls.length, 1);
});

test('blocked script, missing runtime and SDK errors never attach a failing provider or log details', async () => {
  for (const failure of ['blocked', 'missing', 'partial', 'sdk']) {
    const f = fixture({ fail: failure === 'sdk' });
    const pending = f.start({});
    if (failure === 'partial') f.window.grecaptcha = { enterprise: { ready: enterprise.ready } };
    if (failure === 'sdk') f.window.grecaptcha = { enterprise };
    if (failure === 'blocked') f.scripts[0].onerror();
    else f.scripts[0].onload();
    await pending;
    assert.equal(f.calls.length, 0);
    assert.deepEqual(f.warnings, [['Firebase App Check monitoring is unavailable in this browser.']]);
  }
});
