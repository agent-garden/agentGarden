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
  const scripts = [], calls = [], warnings = [], imports = [], timers = new Map();
  const window = origin ? { location: { origin } } : undefined;
  const exports = {};
  runInNewContext(outputText, {
    exports, window,
    setTimeout(fn, ms) { timers.set(fn, ms); return fn; },
    clearTimeout(fn) { timers.delete(fn); },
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
  return { start: exports.startAppCheckMonitoring, subscribe: exports.subscribeAfterAppCheck,
    window, scripts, calls, warnings, imports, timers };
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

test('subscriptions share startup, cancel stale sources and attach only after provider registration', async () => {
  const f = fixture();
  const app = {};
  const events = [];
  const listen = name => () => {
    events.push([name, f.calls.length]);
    return () => events.push(['stop', name]);
  };
  const stale = f.subscribe(app, listen('stale'));
  const pending = f.start(app);
  const stop = f.subscribe(app, listen('active'));
  assert.equal(pending, f.start(app));
  assert.equal(f.timers.size, 1);
  stale();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(events, []);
  f.window.grecaptcha = { enterprise };
  f.scripts[0].onload();
  await pending;
  assert.equal(f.timers.size, 0);
  assert.deepEqual(events, [['active', 1]]);
  stop();
  stop();
  assert.deepEqual(events, [['active', 1], ['stop', 'active']]);
});

test('one bounded wait per app releases reads even if the script hangs and still accepts late readiness', async () => {
  const f = fixture();
  const app = {};
  let reads = 0;
  const stop = f.subscribe(app, () => { reads++; return () => {}; });
  const [[release, delay]] = f.timers;
  assert.ok(delay > 0 && delay <= 5000);
  release();
  await f.start(app);
  assert.equal(reads, 1);
  assert.equal(f.calls.length, 0);
  f.window.grecaptcha = { enterprise };
  f.scripts[0].onload();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.calls.length, 1);
  assert.equal(reads, 1);
  stop();
});

test('a blocked script releases pending reads and local subscriptions start synchronously', async () => {
  for (const origin of ['https://agentgarden.org', 'http://localhost:9376']) {
    const f = fixture({ origin });
    const app = {};
    let active = false;
    const stop = f.subscribe(app, () => { active = true; return () => { active = false; }; });
    if (origin.startsWith('https:')) {
      assert.equal(active, false);
      f.scripts[0].onerror();
      await f.start(app);
    }
    assert.equal(active, true);
    assert.equal(f.timers.size, 0);
    stop();
    assert.equal(active, false);
  }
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

// Exercise the real bootstrap and session listener. In Firebase Auth the first
// getAuth call can start the account lookup before any observer is registered.
function authFixture(options) {
  const f = fixture(options);
  const app = {}, auth = { app }, starts = [];
  let next, fail, stops = 0;
  const sdk = {
    getAuth(source) {
      assert.equal(source, app);
      starts.push(f.calls.some(([registered]) => registered === source));
      return auth;
    },
    onAuthStateChanged(instance, listener, error) {
      assert.equal(instance, auth);
      next = listener;
      fail = error;
      return () => { stops++; };
    },
  };
  function load(file) {
    const text = readFileSync(new URL('../src/firebase/' + file, import.meta.url), 'utf8');
    const { outputText } = ts.transpileModule(text, {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
    });
    const exports = {};
    runInNewContext(outputText, {
      exports,
      require(name) {
        if (name === './app-check') return { subscribeAfterAppCheck: f.subscribe };
        if (name === 'firebase/auth') return sdk;
        if (name === 'firebase/app') return { getApps: () => [app], getApp: () => app };
        if (name === 'firebase/firestore') return { getFirestore: () => ({ app }) };
        return {}; // Unrelated re-exports from the Firebase entry point.
      },
    });
    return exports;
  }
  const services = load('index.ts').initializeFirebase();
  assert.equal(services.firestore.app, app);
  assert.deepEqual(starts, []);
  const { listenToAuth } = load('auth-session.ts');
  return {
    ...f, app, auth, starts, listen: publish => listenToAuth(app, publish),
    emit: user => next(user), reject: error => fail(error), stops: () => stops,
  };
}

test('session restoration waits for registration across remounts, then publishes sign-in and sign-out', async () => {
  const f = authFixture();
  const sessions = [];
  const cancel = f.listen(() => assert.fail('stale listener'));
  cancel();
  const stop = f.listen(session => sessions.push(session));
  const ready = f.start(f.app);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(f.starts, []);
  assert.equal(sessions.length, 0);
  f.window.grecaptcha = { enterprise };
  f.scripts[0].onload();
  await ready;
  assert.deepEqual(f.starts, [true]);
  assert.equal(sessions.length, 0);
  const user = {};
  f.emit(user);
  f.emit(null);
  assert.equal(sessions[0].auth, f.auth);
  assert.equal(sessions[0].user, user);
  assert.equal(sessions[1].user, null);
  assert.equal(sessions[1].auth, f.auth);
  stop();
  stop();
  assert.equal(f.stops(), 1);
});

test('saved sessions survive blocked and stalled scripts without duplicate observers on late startup', async () => {
  for (const mode of ['blocked', 'stalled']) {
    const f = authFixture();
    const sessions = [];
    const stop = f.listen(session => sessions.push(session));
    if (mode === 'blocked') f.scripts[0].onerror();
    else {
      const [[release, delay]] = f.timers;
      assert.ok(delay > 0 && delay <= 5000);
      release();
    }
    await f.start(f.app);
    assert.deepEqual(f.starts, [false]);
    const user = {};
    f.emit(user);
    assert.equal(sessions[0].user, user);
    if (mode === 'stalled') {
      f.window.grecaptcha = { enterprise };
      f.scripts[0].onload();
      await new Promise(resolve => setImmediate(resolve));
      assert.equal(f.calls.length, 1);
      assert.equal(f.starts.length, 1);
    }
    stop();
    assert.equal(f.stops(), 1);
  }
});

test('without monitoring, Auth initializes immediately and retains errors for the UI', () => {
  const f = authFixture({ origin: 'http://localhost:9002' });
  let session;
  const stop = f.listen(value => { session = value; });
  assert.deepEqual(f.starts, [false]);
  const error = new Error('session failed');
  f.reject(error);
  assert.equal(session.auth, f.auth);
  assert.equal(session.user, null);
  assert.equal(session.userError, error);
  assert.equal(f.scripts.length, 0);
  stop();
  assert.equal(f.stops(), 1);
});
