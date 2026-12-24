import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';
import ts from 'typescript';
import { ReCaptchaEnterpriseProvider } from 'firebase/app-check';

// Run the client module with a fake DOM and SDK. No keys or network required.
const source = readFileSync(new URL('../src/firebase/app-check.ts', import.meta.url), 'utf8');
const { outputText } = ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
});
const enterprise = { ready: callback => callback(), render() {}, execute() {} };

function fixture({ origin = 'https://agentgarden.org', key = ' fixture ', fail = false } = {}) {
  const scripts = [], calls = [], warnings = [], imports = [], timers = new Map();
  const window = origin ? Object.assign(new EventTarget(), { location: { origin } }) : undefined;
  const document = Object.assign(new EventTarget(), {
    hidden: false,
    createElement: tag => ({ tag, remove() { this.removed = true; } }),
    head: { appendChild: script => scripts.push(script) },
  });
  const providers = [];
  let now = 1;
  const exports = {};
  runInNewContext(outputText, {
    exports, window, document, Date: { now: () => now },
    setTimeout(fn, ms) { timers.set(fn, ms); return fn; },
    clearTimeout(fn) { timers.delete(fn); },
    process: { env: { NEXT_PUBLIC_FIREBASE_APP_CHECK_SITE_KEY: key } },
    console: { warn: (...args) => warnings.push(args) },
    require(name) {
      imports.push(name);
      return {
        ReCaptchaEnterpriseProvider: class {
          constructor(siteKey) { this.siteKey = siteKey; }
          getToken() { return window.grecaptcha.enterprise.execute(); }
        },
        initializeAppCheck(app, options) {
          if (fail) throw new Error('private error detail');
          providers.push(options.provider);
          calls.push([app, options.provider.siteKey, options.isTokenAutoRefreshEnabled]);
        },
      };
    },
  });
  return { start: exports.startAppCheckMonitoring, subscribe: exports.subscribeAfterAppCheck,
    window, document, scripts, calls, warnings, imports, timers, providers,
    advance(ms) { now += ms; },
    expire() {
      const [[fire, ms]] = timers;
      timers.delete(fire);
      now += ms;
      fire();
      return ms;
    },
  };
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

const flush = () => new Promise(resolve => setImmediate(resolve));

test('online, focus and visible-tab recovery each register once without replaying Auth or reads', async () => {
  for (const trigger of ['online', 'focus', 'visibilitychange']) {
    const f = authFixture();
    const stop = f.listen(() => {});
    let reads = 0;
    const stopRead = f.subscribe(f.app, () => { reads++; return () => {}; });
    f.scripts[0].onerror();
    await f.start(f.app);
    assert.equal(f.scripts[0].removed, true);
    assert.deepEqual(f.starts, [false]);
    assert.equal(reads, 1);
    const target = trigger === 'visibilitychange' ? f.document : f.window;
    f.document.hidden = true;
    target.dispatchEvent(new Event(trigger));
    assert.equal(f.scripts.length, 1);
    f.document.hidden = false;
    target.dispatchEvent(new Event(trigger));
    f.window.dispatchEvent(new Event('focus'));
    assert.equal(f.scripts.length, 2);
    assert.equal(f.scripts[1].src, f.scripts[0].src);
    f.window.grecaptcha = { enterprise };
    f.scripts[1].onload();
    await flush();
    assert.deepEqual(f.calls, [[f.app, 'fixture', true]]);
    f.advance(60_000);
    f.window.dispatchEvent(new Event('online'));
    f.document.dispatchEvent(new Event('visibilitychange'));
    await flush();
    assert.equal(f.scripts.length, 2);
    assert.equal(f.timers.size, 0);
    assert.equal(reads, 1);
    assert.equal(f.starts.length, 1);
    stop();
    stopRead();
    assert.equal(f.stops(), 1);
  }
});

test('repeated blocking throttles retries and never delays later subscriptions', async () => {
  const f = fixture();
  const app = {};
  const pending = f.start(app);
  f.scripts[0].onerror();
  await pending;
  f.window.dispatchEvent(new Event('online'));
  f.scripts[1].onerror();
  await flush();
  for (let i = 0; i < 20; i++) f.window.dispatchEvent(new Event('focus'));
  assert.equal(f.start(app), pending);
  assert.equal(f.scripts.length, 2);
  assert.equal(f.timers.size, 1);
  assert.equal(f.warnings.length, 1);
  assert.equal(f.expire(), 30_000);
  f.window.grecaptcha = { enterprise };
  f.scripts[2].onload();
  await flush();
  assert.equal(f.calls.length, 1);
});

test('a stalled secondary script can recover and stale ready callbacks cannot double-register', async () => {
  const f = fixture();
  let stale;
  const pending = f.start({});
  f.window.grecaptcha = { enterprise: { ready(cb) { stale = cb; } } };
  f.scripts[0].onload();
  await flush();
  assert.equal(f.expire(), 5000);
  await pending;
  f.window.dispatchEvent(new Event('online'));
  assert.equal(f.scripts[0].removed, true);
  f.window.grecaptcha = { enterprise };
  f.scripts[1].onload();
  await flush();
  assert.equal(f.calls.length, 1);
  stale();
  await flush();
  assert.equal(f.calls.length, 1);
  assert.equal(f.timers.size, 0);
});

test('a stuck network load gets an independent request and ignores late completion', async () => {
  const f = fixture();
  const app = {};
  const pending = f.start(app);
  f.expire();
  await pending;
  f.window.dispatchEvent(new Event('online'));
  assert.equal(f.scripts[1].src, f.scripts[0].src + '?render=fixture');
  f.window.grecaptcha = { enterprise };
  f.scripts[1].onload();
  await flush();
  f.scripts[0].onload();
  await flush();
  assert.equal(f.calls.length, 1);
  assert.equal(f.timers.size, 0);
});

test('installed Enterprise SDK still supports the provider timeout adapter', () => {
  assert.equal(typeof ReCaptchaEnterpriseProvider.prototype.getToken, 'function');
});

test('a stuck token attempt times out, cools down and later returns only the SDK result', async () => {
  const f = fixture();
  let finish, attempts = 0;
  f.window.grecaptcha = { enterprise: { ...enterprise, execute() {
    attempts++;
    return new Promise(resolve => { finish = resolve; });
  } } };
  await f.start({});
  const [provider] = f.providers;
  const stuck = provider.getToken();
  assert.equal(f.expire(), 10_000);
  await assert.rejects(stuck, /timed out/);
  await assert.rejects(provider.getToken(), /cooling down/);
  assert.equal(attempts, 1);
  const finishLate = finish;
  f.advance(30_000);
  const sdkToken = { token: 'fixture', expireTimeMillis: 123456 };
  const retry = provider.getToken();
  finish(sdkToken);
  assert.equal(await retry, sdkToken);
  finishLate({ token: 'too late' });
  await flush();
  assert.equal(attempts, 2);
  assert.equal(f.timers.size, 0);
  f.window.grecaptcha.enterprise.execute = async () => { throw new Error('SDK throttled'); };
  await assert.rejects(provider.getToken(), /SDK throttled/);
  assert.equal(f.timers.size, 0);
});
