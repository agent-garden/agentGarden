import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';
import ts from 'typescript';
import { ReCaptchaEnterpriseProvider } from 'firebase/app-check';

// Run the client module with a fake DOM and SDK. No keys or network required.
function compile(file) {
  const source = readFileSync(new URL('../src/firebase/' + file, import.meta.url), 'utf8');
  return ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
}
const outputText = compile('app-check.ts');
const verificationText = compile('verification.ts');
const enterprise = { ready: callback => callback(), render() {}, execute() {} };

function fixture({ origin = 'https://agentgarden.org', key = ' fixture ', fail = false, preflight, firestorePreflight } = {}) {
  const scripts = [], calls = [], warnings = [], imports = [], timers = new Map();
  const window = origin ? Object.assign(new EventTarget(), { location: { origin } }) : undefined;
  const document = Object.assign(new EventTarget(), {
    hidden: false,
    createElement: tag => ({ tag, remove() { this.removed = true; } }),
    head: { appendChild: script => scripts.push(script) },
  });
  const providers = [];
  const registrations = new Map();
  const env = {
    NEXT_PUBLIC_FIREBASE_APP_CHECK_SITE_KEY: key,
    NEXT_PUBLIC_APP_CHECK_AUTH_PREFLIGHT: preflight,
    NEXT_PUBLIC_APP_CHECK_FIRESTORE_PREFLIGHT: firestorePreflight,
  };
  let now = 1;
  const exports = {};
  const globals = {
    window, document, Date: { now: () => now },
    setTimeout(fn, ms) { timers.set(fn, ms); return fn; },
    clearTimeout(fn) { timers.delete(fn); },
    process: { env },
    console: { warn: (...args) => warnings.push(args) },
  };
  const network = [];
  const verification = {};
  runInNewContext(verificationText, { ...globals, exports: verification });
  runInNewContext(outputText, {
    ...globals, exports,
    require(name) {
      if (name === './verification') return verification;
      if (name === 'firebase/firestore') return {
        async disableNetwork(db) { network.push(['disable', db]); },
        async enableNetwork(db) { network.push(['enable', db]); },
      };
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
          const registration = { app, listeners: new Set(), waiters: [] };
          registrations.set(app, registration);
          return registration;
        },
        onTokenChanged(registration, next, error) {
          const listener = typeof next === 'function' ? { next, error } : next;
          registration.listeners.add(listener);
          return () => registration.listeners.delete(listener);
        },
        async getToken(registration, forceRefresh) {
          if (registration.token && !forceRefresh) return registration.token;
          return new Promise((resolve, reject) => registration.waiters.push({ next: resolve, error: reject }));
        },
      };
    },
  });
  return { start: exports.startAppCheckMonitoring, subscribe: exports.subscribeAfterAppCheck,
    appCheck: exports, verification, globals, network,
    tokenEvent(app, error, cached = false) {
      const registration = registrations.get(app);
      // Firebase 11 can notify listeners with a cached token even as the
      // public getToken(..., true) promise rejects on a failed refresh.
      if (!cached) registration.token = error ? undefined : { token: 'test-token' };
      for (const listener of registration.listeners) {
        if (registration.token) listener.next(registration.token);
        else listener.error?.(error);
      }
      for (const waiter of registration.waiters.splice(0)) {
        if (error) waiter.error(error);
        else waiter.next(registration.token);
      }
    },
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
    const exports = {};
    runInNewContext(compile(file), {
      ...f.globals, exports,
      require(name) {
        if (name === './app-check') return f.appCheck;
        if (name === './verification') return f.verification;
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
  const { listenToAuth, checkSignedInProfile } = load('auth-session.ts');
  return {
    ...f, app, auth, starts, checkSignedInProfile, listen: publish => listenToAuth(app, publish),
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

test('opt-in Auth preflight waits through blocked scripts and failed token exchange, then restores once', async () => {
  const f = authFixture({ preflight: 'true' });
  const sessions = [];
  const cancel = f.listen(() => assert.fail('cancelled preflight'));
  const stop = f.listen(session => sessions.push(session));
  f.scripts[0].onerror();
  await f.start(f.app);
  assert.deepEqual(f.starts, []);
  f.window.dispatchEvent(new Event('online'));
  f.window.grecaptcha = { enterprise };
  f.scripts[1].onload();
  await flush();
  f.tokenEvent(f.app, new Error('token exchange denied'));
  await flush();
  assert.deepEqual(f.starts, []);
  cancel();
  f.tokenEvent(f.app);
  await flush();
  assert.deepEqual(f.starts, [true]);
  const user = {};
  f.emit(user);
  f.tokenEvent(f.app);
  await flush();
  assert.deepEqual(f.starts, [true]);
  assert.equal(sessions.length, 1);
  assert.equal(sessions[0].user, user);
  stop();
  assert.equal(f.stops(), 1);
});

test('App Check rejection detection excludes credential and ordinary permission errors', () => {
  const { isAppCheckRejection, actionFailureHint, verificationFor } = fixture().verification;
  for (const code of ['auth/invalid-app-credential', 'auth/missing-app-credential',
    'auth/invalid-app-check-token', 'auth/firebase-app-check-token-is-invalid.', 'appCheck/fetch-status-error']) {
    assert.equal(isAppCheckRejection({ code }), true, code);
  }
  assert.equal(isAppCheckRejection({ code: 'auth/internal-error', message: 'INVALID_APP_CHECK_TOKEN' }), true);
  for (const code of ['auth/invalid-credential', 'auth/wrong-password', 'permission-denied', 'unauthenticated']) {
    assert.equal(isAppCheckRejection({ code }), false, code);
  }
  const app = {}, denied = { code: 'permission-denied' };
  verificationFor(app).update('blocked');
  assert.match(actionFailureHint(app, denied), /reCAPTCHA/);
  assert.doesNotMatch(actionFailureHint(app, { code: 'auth/wrong-password' }), /reCAPTCHA/);
  verificationFor(app).update('ready');
  assert.doesNotMatch(actionFailureHint(app, denied), /reCAPTCHA/);
  assert.match(actionFailureHint(app, { ...denied, message: 'App Check token is invalid' }), /reCAPTCHA/);
});

async function readFixture({ blocked = true } = {}) {
  const f = fixture();
  const app = {}, failures = [], errors = [], stops = [];
  f.window.grecaptcha = { enterprise };
  await f.start(app);
  f.tokenEvent(app, blocked ? new Error('exchange failed') : undefined);
  const stop = f.appCheck.subscribeToRead({ app }, fail => {
    const index = failures.push(fail) - 1;
    return () => stops.push(index);
  }, (error, recovering) => errors.push([error, recovering]));
  await flush();
  assert.equal(failures.length, 1);
  return { ...f, app, failures, errors, stops, stop };
}

test('a denied Firestore read waits for a token, reopens once, then surfaces terminal errors', async () => {
  for (const code of ['permission-denied', 'unauthenticated']) {
    const f = await readFixture();
    const denial = { code };
    f.failures[0](denial);
    assert.deepEqual(f.errors, [[denial, true]]);
    f.tokenEvent(f.app, new Error('still blocked'));
    await flush();
    assert.equal(f.failures.length, 1);
    f.tokenEvent(f.app);
    await flush();
    assert.equal(f.failures.length, 2);
    assert.deepEqual(f.network, [], 'an already registered provider updates the existing stream');
    assert.deepEqual(f.stops, [0]);
    f.tokenEvent(f.app, new Error('blocked again'));
    f.failures[1](denial);
    f.tokenEvent(f.app);
    await flush();
    assert.deepEqual(f.errors, [[denial, true], [denial, false]]);
    assert.equal(f.failures.length, 2);
    f.stop();
    assert.deepEqual(f.stops, [0, 1]);
  }
});

test('unsubscribing cancels a pending read recovery', async () => {
  const f = await readFixture();
  let waiting;
  const stopObserving = f.verification.listenToVerification(f.app, state => { waiting = state.waiting; });
  f.failures[0]({ code: 'permission-denied' });
  assert.equal(waiting, true);
  f.stop();
  assert.equal(waiting, false);
  stopObserving();
  f.tokenEvent(f.app);
  await flush();
  assert.equal(f.failures.length, 1);
  assert.deepEqual(f.stops, [0]);
});

test('a token that arrives ahead of a blocked read rejection still permits exactly one retry', async () => {
  const f = await readFixture();
  f.tokenEvent(f.app);
  const denial = { code: 'permission-denied' };
  f.failures[0](denial);
  await flush();
  assert.deepEqual(f.errors, [[denial, true]]);
  assert.equal(f.failures.length, 2);
  f.tokenEvent(f.app);
  await flush();
  assert.equal(f.failures.length, 2);
  f.stop();
});

test('a healthy rules denial stays terminal, as does an unrelated error while blocked', async () => {
  for (const blocked of [false, true]) {
    const f = await readFixture({ blocked });
    const error = { code: blocked ? 'failed-precondition' : 'permission-denied' };
    f.failures[0](error);
    f.tokenEvent(f.app);
    await flush();
    assert.deepEqual(f.errors, [[error, false]]);
    assert.equal(f.failures.length, 1);
    f.stop();
  }
});

test('explicit App Check denial ignores the cached token emitted during a failed forced refresh', async () => {
  const f = await readFixture({ blocked: false });
  const denial = { code: 'permission-denied', message: 'Invalid App Check token' };
  f.failures[0](denial);
  assert.deepEqual(f.errors, [[denial, true]]);
  const state = f.verification.verificationFor(f.app);
  const failed = state.retry();
  f.tokenEvent(f.app, new Error('refresh failed'), true);
  await failed;
  assert.equal(f.failures.length, 1);
  const retry = state.retry();
  f.tokenEvent(f.app);
  await retry;
  assert.equal(f.failures.length, 2);
  f.stop();
});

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

test('simultaneous reads denied before registration share one reconnect after token recovery', async () => {
  const f = fixture();
  const app = {}, db = { app }, failures = [], errors = [];
  const watch = () => f.appCheck.subscribeToRead(db, fail => {
    failures.push(fail);
    return () => {};
  }, (_error, recovering) => errors.push(recovering));
  const stops = [watch(), watch(), watch()];
  f.scripts[0].onerror();
  await f.start(app);
  failures.forEach(fail => fail({ code: 'permission-denied' }));
  assert.deepEqual(errors, [true, true, true]);
  f.verification.verificationFor(app).retry();
  f.window.grecaptcha = { enterprise };
  f.scripts[1].onload();
  await flush();
  assert.deepEqual(f.network, []);
  f.tokenEvent(app);
  stops[0](); // Unmount during the SDK's token notification.
  await flush();
  assert.deepEqual(f.network, [['disable', db], ['enable', db]]);
  assert.equal(failures.length, 5);
  stops.slice(1).forEach(stop => stop());
});

test('an ordinary denial without monitoring never schedules recovery', () => {
  const f = fixture({ key: null });
  const app = {};
  let failure, recovering;
  const stop = f.appCheck.subscribeToRead({ app }, fail => {
    failure = fail;
    return () => {};
  }, (_error, retrying) => { recovering = retrying; });
  failure({ code: 'permission-denied' });
  assert.equal(recovering, false);
  assert.deepEqual(f.network, []);
  assert.equal(f.scripts.length, 0);
  stop();
});

test('Firestore preflight waits through a failed exchange and drops cancelled listeners', async () => {
  const f = authFixture({ firestorePreflight: 'true' });
  const db = { app: f.app }, opened = [], closed = [];
  const watch = label => f.appCheck.subscribeToRead(db, () => {
    opened.push(label);
    return () => closed.push(label);
  }, () => assert.fail('no read should be rejected'));
  const stopAuth = f.listen(() => {});
  const cancel = watch('stale');
  const stop = watch('active');
  f.scripts[0].onerror();
  await f.start(f.app);
  assert.deepEqual(f.starts, [false], 'Auth is still monitoring independently');
  assert.deepEqual(opened, []);
  let waiting;
  const observe = f.verification.listenToVerification(f.app, state => { waiting = state.waiting; });
  assert.equal(waiting, true);
  f.verification.verificationFor(f.app).retry();
  f.window.grecaptcha = { enterprise };
  f.scripts[1].onload();
  await flush();
  f.tokenEvent(f.app, new Error('exchange failed'));
  assert.deepEqual(opened, []);
  cancel();
  f.tokenEvent(f.app);
  f.tokenEvent(f.app);
  assert.equal(waiting, false);
  assert.deepEqual(opened, ['active']);
  assert.deepEqual(f.network, []);
  stop();
  stop();
  assert.deepEqual(closed, ['active']);
  observe();
  stopAuth();
});

test('Auth preflight alone leaves Firestore monitoring and both gates skip unconfigured origins', async () => {
  for (const local of [false, true]) {
    const f = authFixture(local
      ? { origin: 'http://localhost:9002', preflight: 'true', firestorePreflight: 'true' }
      : { preflight: 'true' });
    const stopAuth = f.listen(() => {});
    let reads = 0;
    const stop = f.appCheck.subscribeToRead({ app: f.app }, () => {
      reads++;
      return () => {};
    }, () => assert.fail('unexpected denial'));
    if (!local) {
      f.scripts[0].onerror();
      await f.start(f.app);
    }
    assert.equal(reads, 1);
    assert.deepEqual(f.starts, local ? [false] : []);
    stopAuth();
    stop();
  }
});

test('a cached token starts both preflights exactly once and rules denials remain terminal', async () => {
  const f = authFixture({ preflight: 'true', firestorePreflight: 'true' });
  f.window.grecaptcha = { enterprise };
  await f.start(f.app);
  f.tokenEvent(f.app);
  const failures = [], errors = [];
  const stopAuth = f.listen(() => {});
  const stop = f.appCheck.subscribeToRead({ app: f.app }, fail => {
    failures.push(fail);
    return () => {};
  }, (error, recovering) => errors.push([error.code, recovering]));
  await flush();
  failures[0]({ code: 'permission-denied' });
  f.tokenEvent(f.app);
  await flush();
  assert.deepEqual(f.starts, [true]);
  assert.equal(failures.length, 1);
  assert.deepEqual(errors, [['permission-denied', false]]);
  assert.deepEqual(f.network, []);
  stop();
  stopAuth();
});

test('retrying a failed profile lookup uses the signed-in user and never restarts Auth', async () => {
  const f = authFixture();
  const user = { getIdToken: async () => 'test-only' };
  const lookups = [];
  const lookup = async token => {
    lookups.push(token);
    if (lookups.length === 1) throw new Error('unavailable');
    return { hasProfile: true };
  };
  const check = () => f.checkSignedInProfile(user, () => true, lookup);
  assert.equal(await check(), 'failed');
  assert.equal(lookups.length, 1);
  assert.equal(await check(), 'ready');
  assert.deepEqual(lookups, ['test-only', 'test-only']);
  assert.deepEqual(f.starts, []);
});

test('switching accounts discards stale tokens, profile responses and admin refreshes', async () => {
  const { checkSignedInProfile } = authFixture();
  for (const phase of ['token', 'lookup', 'error', 'refresh']) {
    let current = true, lookups = 0, refreshes = 0;
    const user = {
      async getIdToken(force) {
        if (force) refreshes++;
        if (phase === (force ? 'refresh' : 'token')) current = false;
        return 'test-only';
      },
    };
    const result = await checkSignedInProfile(user, () => current, async () => {
      lookups++;
      if (phase === 'lookup' || phase === 'error') current = false;
      if (phase === 'error') throw new Error('obsolete');
      return { hasProfile: true, isAdmin: true };
    });
    assert.equal(result, 'stale', phase);
    assert.equal(lookups, phase === 'token' ? 0 : 1);
    assert.equal(refreshes, phase === 'refresh' ? 1 : 0);
  }
});

test('a pending invite and a failed claim refresh have distinct recovery paths', async () => {
  const { checkSignedInProfile } = authFixture();
  let refreshes = 0;
  const user = {
    async getIdToken(force) {
      if (force && ++refreshes === 1) throw new Error('refresh failed');
      return 'test-only';
    },
  };
  const check = profile => checkSignedInProfile(user, () => true, async () => profile);
  assert.equal(await check({ hasProfile: false }), 'invite');
  assert.equal(await check({ hasProfile: true, created: true }), 'created');
  assert.equal(await check({ hasProfile: true }), 'ready');
  assert.equal(refreshes, 0);
  assert.equal(await check({ hasProfile: true, isAdmin: true }), 'failed');
  assert.equal(await check({ hasProfile: true, isAdmin: true }), 'ready');
  assert.equal(refreshes, 2);
});

const exchangeDenied = { code: 'appCheck/initial-throttle', customData: { httpStatus: 403 } };

test('only a long App Check exchange throttle offers a reload', () => {
  const { needsVerificationReload } = fixture().verification;
  for (const code of ['appCheck/initial-throttle', 'appCheck/throttled', 'appCheck/fetch-status-error']) {
    for (const httpStatus of [403, 404, 429, 500, 503]) {
      assert.equal(needsVerificationReload({ code, customData: { httpStatus } }), [403, 404].includes(httpStatus));
    }
  }
  for (const code of ['permission-denied', 'auth/wrong-password', 'appCheck/recaptcha-error', undefined]) {
    assert.equal(needsVerificationReload({ ...exchangeDenied, code, message: '403' }), false);
  }
  assert.equal(needsVerificationReload(new Error('403')), false);
  assert.equal(needsVerificationReload(null), false);
});

test('403 persists across downstream errors and remounts without automatic reload or another exchange', async () => {
  const f = authFixture({ preflight: 'true', firestorePreflight: 'true' });
  let reloads = 0, reads = 0;
  f.window.location.reload = () => { reloads++; };
  f.window.grecaptcha = { enterprise };
  const stop = f.listen(() => {});
  const close = f.appCheck.subscribeToRead({ app: f.app }, () => { reads++; return () => {}; }, assert.fail);
  await f.start(f.app);
  await flush();
  f.tokenEvent(f.app, exchangeDenied);
  const state = f.verification.verificationFor(f.app);
  assert.equal(state.reloadRequired, true);
  state.update('blocked'); // A sign-in or listener rejection can follow the exchange.
  f.tokenEvent(f.app, new Error('another failure'));
  let snapshot;
  const unsubscribe = f.verification.listenToVerification(f.app, next => { snapshot = next; });
  assert.equal(snapshot.reloadRequired, true);
  assert.equal(snapshot.waiting, true);
  assert.match(f.verification.actionFailureHint(f.app, { code: 'permission-denied' }), /reload/);
  for (const event of ['online', 'focus']) f.window.dispatchEvent(new Event(event));
  f.document.dispatchEvent(new Event('visibilitychange'));
  await state.retry(); // A stale click must never repeat the exchange.
  assert.equal(state.status, 'blocked');
  assert.equal(reloads, 0);
  assert.deepEqual(f.starts, []);
  assert.equal(reads, 0);
  f.tokenEvent(f.app);
  assert.equal(snapshot.reloadRequired, false);
  assert.equal(snapshot.waiting, false);
  assert.deepEqual(f.starts, [true]);
  assert.equal(reads, 1);
  unsubscribe();
  stop();
  close();
});

test('forced refresh 403 with a cached token never unblocks the rejected read', async () => {
  const f = await readFixture({ blocked: false });
  f.failures[0]({ code: 'permission-denied', message: 'Invalid App Check token' });
  const state = f.verification.verificationFor(f.app);
  const refresh = state.retry();
  f.tokenEvent(f.app, exchangeDenied, true);
  await refresh;
  await flush();
  assert.equal(state.status, 'blocked');
  assert.equal(state.reloadRequired, true);
  assert.equal(f.failures.length, 1);
  f.stop();
});

test('a retry during the widget cooldown waits once and yields to earlier SDK recovery', async () => {
  for (const outcome of ['retry', 'recovered', 'denied', 'failed']) {
    const f = fixture(), app = {};
    f.window.grecaptcha = { enterprise: { ...enterprise, execute: () => new Promise(() => {}) } };
    await f.start(app);
    const state = f.verification.verificationFor(app);
    const request = f.providers[0].getToken();
    assert.equal(f.expire(), 10_000);
    await assert.rejects(request, /timed out/);
    f.tokenEvent(app, new Error('timed out'));
    f.advance(5_000);
    await state.retry();
    await state.retry();
    f.tokenEvent(app, new Error('cooling down'));
    assert.equal(state.status, 'checking');
    assert.equal(f.timers.size, 1);
    if (outcome === 'retry') {
      assert.equal(f.expire(), 26_000);
      assert.equal(state.status, 'checking');
    } else if (outcome === 'recovered' || outcome === 'failed') {
      f.advance(25_000); // SDK refresh at the end of cooldown wins the race.
    }
    f.tokenEvent(app, outcome === 'denied' ? exchangeDenied : outcome === 'failed' ? new Error('offline') : undefined);
    await flush();
    assert.equal(f.timers.size, 0);
    assert.equal(state.status, ['denied', 'failed'].includes(outcome) ? 'blocked' : 'ready');
    assert.equal(state.reloadRequired, outcome === 'denied');
  }
});
