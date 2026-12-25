import type { FirebaseApp } from 'firebase/app';
import type { AppCheckToken, ReCaptchaEnterpriseProvider } from 'firebase/app-check';
import { disableNetwork, enableNetwork, type Firestore, type FirestoreError } from 'firebase/firestore';
import { isAppCheckRejection, needsVerificationReload, verificationFor } from './verification';

const startup = new WeakMap<FirebaseApp, Promise<void>>();
const registered = new WeakSet<FirebaseApp>();
const startupTimeoutMs = 5_000;
const retryIntervalMs = 30_000;
const tokenTimeoutMs = 10_000;
// Firebase 11 also schedules its first retry at 30 seconds. Let its token
// event settle first so a user retry doesn't force a second exchange.
const retryGraceMs = 1_000;
let ready: Promise<void> | undefined;
let ownedScript: { element: HTMLScriptElement; pending: boolean } | undefined;

async function loadEnterprise(siteKey: string) {
  // In Firebase 11 a blocked script can leave the provider's token promise
  // pending forever. Only attach it to Auth and Firestore once Google is ready.
  const browser = window as Window & {
    grecaptcha?: {
      enterprise?: { ready(callback: () => void): void; render?: unknown; execute?: unknown };
    };
  };
  // A blocked secondary script can leave an incomplete grecaptcha stub.
  // Only replace the script we inserted, never another integration's script.
  if (ownedScript || !browser.grecaptcha?.enterprise) {
    // Browsers can coalesce a second request with one still in flight.
    // Use Google's score-key URL only for a pending fetch. Explicit errors
    // always retry the original URL after a browser recovery signal.
    const pending = ownedScript?.pending;
    ownedScript?.element.remove();
    await new Promise<void>((resolve, reject) => {
      const script = document.createElement('script');
      const request = { element: script, pending: true };
      ownedScript = request;
      const src = 'https://www.google.com/recaptcha/enterprise.js';
      script.src = pending ? src + '?render=' + encodeURIComponent(siteKey) : src;
      script.async = true;
      script.onload = () => {
        request.pending = false;
        resolve();
      };
      script.onerror = () => {
        request.pending = false;
        script.remove();
        reject(new Error('reCAPTCHA script unavailable'));
      };
      document.head.appendChild(script);
    });
  }
  const enterprise = browser.grecaptcha?.enterprise;
  if (!enterprise) throw new Error('reCAPTCHA did not load');
  await new Promise<void>(resolve => enterprise.ready(resolve));
  if (typeof enterprise.render !== 'function' || typeof enterprise.execute !== 'function') {
    throw new Error('reCAPTCHA is incomplete');
  }
}

// Firebase 11 shares one pending provider request across Auth and Firestore.
// Bound that request itself so a stalled widget or exchange cannot hang both.
// The SDK omits this method from its public types. Test the installed provider
// contract on upgrades, and leave token validation, caching and refresh to it.
function monitoringProvider(Enterprise: typeof ReCaptchaEnterpriseProvider, siteKey: string) {
  const Base = Enterprise as new (key: string) => ReCaptchaEnterpriseProvider & {
    getToken(): Promise<AppCheckToken>;
  };
  if (typeof Base.prototype.getToken !== 'function') throw new Error('Unsupported App Check provider');

  return new class extends Base {
    private retryAfter = 0;

    get retryDelay() {
      return Math.max(0, this.retryAfter - Date.now());
    }

    override async getToken() {
      if (this.retryDelay > 0) throw new Error('App Check request cooling down');
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        return await Promise.race([
          super.getToken(),
          new Promise<never>((_, reject) => {
            timer = setTimeout(() => {
              this.retryAfter = Date.now() + retryIntervalMs;
              reject(new Error('App Check request timed out'));
            }, tokenTimeoutMs);
          }),
        ]);
      } finally {
        clearTimeout(timer);
      }
    }
  }(siteKey);
}

function monitor(app: FirebaseApp, siteKey: string, release: () => void) {
  const state = verificationFor(app);
  let current: Promise<void> | undefined;
  let retryAfter = 0;
  let scheduled: ReturnType<typeof setTimeout> | undefined;

  function clearScheduledRetry() {
    clearTimeout(scheduled);
    scheduled = undefined;
  }

  function stopRecovery() {
    clearScheduledRetry();
    window.removeEventListener('online', retry);
    window.removeEventListener('focus', retry);
    document.removeEventListener('visibilitychange', retry);
  }

  function retry() {
    if (document.hidden || scheduled || state.status === 'checking') return;
    const remaining = retryAfter - Date.now();
    if (remaining > 0) {
      // Remember a reconnect during cooldown without polling blocked clients.
      state.update('checking');
      scheduled = setTimeout(() => {
        scheduled = undefined;
        state.update('blocked');
        retry();
      }, remaining);
      return;
    }
    state.update('checking');
    stopRecovery();
    retryAfter = Date.now() + retryIntervalMs;
    if (ready === current) ready = undefined;
    void attempt();
  }

  function allowRecovery() {
    state.retry = retry;
    state.update('blocked');
    release();
    window.addEventListener('online', retry);
    window.addEventListener('focus', retry);
    document.addEventListener('visibilitychange', retry);
  }

  async function attempt() {
    const loading = ready ??= loadEnterprise(siteKey);
    current = loading;
    const timeout = setTimeout(allowRecovery, startupTimeoutMs);
    try {
      const [sdk] = await Promise.all([import('firebase/app-check'), loading]);
      if (current !== loading) return;
      const provider = monitoringProvider(sdk.ReCaptchaEnterpriseProvider, siteKey);
      const check = sdk.initializeAppCheck(app, {
        provider,
        isTokenAutoRefreshEnabled: true,
      });
      registered.add(app);
      stopRecovery();
      let refreshing = false;
      // External listeners receive an error instead of the SDK's dummy token.
      // A failed forced refresh can also emit the old cached token. In that
      // case defer to the public getToken result before resuming any reads.
      sdk.onTokenChanged(check, () => {
        if (refreshing) return;
        clearScheduledRetry();
        state.update('ready');
      }, error => {
        if (scheduled && provider.retryDelay > 0 && !needsVerificationReload(error)) return;
        clearScheduledRetry();
        state.update('blocked', error);
      });
      state.retry = async () => {
        if (refreshing || scheduled || state.reloadRequired || state.status === 'ready') return;
        state.update('checking');
        // A timed-out widget has a short local cooldown. Honor one explicit
        // retry after it expires, unless the SDK recovers on its own first.
        const delay = provider.retryDelay;
        if (delay > 0) {
          scheduled = setTimeout(() => {
            scheduled = undefined;
            void state.retry?.();
          }, delay + retryGraceMs);
          return;
        }
        refreshing = true;
        try {
          await sdk.getToken(check, true);
          state.update('ready');
        } catch (error) {
          state.update('blocked', error);
        } finally {
          refreshing = false;
        }
      };
      release();
    } catch {
      if (current !== loading) return;
      if (!retryAfter) console.warn('Firebase App Check monitoring is unavailable in this browser.');
      allowRecovery();
    } finally {
      clearTimeout(timeout);
    }
  }

  void attempt();
}

// Child subscriptions can run before the root provider's effect. Share one
// startup deadline per app. Firebase handles token exchange and refresh.
export function startAppCheckMonitoring(app: FirebaseApp) {
  const siteKey = process.env.NEXT_PUBLIC_FIREBASE_APP_CHECK_SITE_KEY?.trim();
  if (!siteKey || typeof window === 'undefined') return;
  if (!['https://agentgarden.org', 'https://www.agentgarden.org'].includes(window.location.origin)) return;

  const existing = startup.get(app);
  if (existing) return existing;

  // Release monitoring-mode callers once. Only terminal read errors opt in
  // to a new subscription. Never replay a sign-in or a write.
  const pending = new Promise<void>(resolve => monitor(app, siteKey, resolve));
  startup.set(app, pending);
  return pending;
}

// Auth and Firestore can be enforced independently. In a preflight build
// registration alone is insufficient: wait for a successful token event.
// Never queue user actions (such as sign-ins or writes) behind this gate.
export function subscribeAfterAppCheck(
  app: FirebaseApp,
  subscribe: () => () => void,
  waitForToken = false,
) {
  const pending = startAppCheckMonitoring(app);
  if (!pending) return subscribe();

  let cancelled = false;
  let unsubscribe: (() => void) | undefined;
  let cancelWait: (() => void) | undefined;
  void pending.then(() => {
    if (cancelled) return;
    if (waitForToken) {
      cancelWait = verificationFor(app).whenReady(() => { unsubscribe = subscribe(); });
    } else {
      unsubscribe = subscribe();
    }
  });
  return () => {
    cancelled = true;
    cancelWait?.();
    unsubscribe?.();
    unsubscribe = undefined;
  };
}

// Firebase 11 can keep a stream opened before App Check registration on
// its original credentials. Share one network restart per affected database,
// only after a terminal denial and token recovery. Other reads stay attached.
const reconnects = new WeakMap<Firestore, Promise<void>>();

function reconnectOnce(db: Firestore) {
  let pending = reconnects.get(db);
  if (!pending) {
    pending = disableNetwork(db).finally(() => enableNetwork(db));
    reconnects.set(db, pending);
  }
  return pending;
}

// Firestore permanently detaches a rejected listener. Only reopen an affected
// read once, after a successful token event. Never retry ordinary rules errors
// on a healthy client, or reconnect a view that has already unmounted.
export function subscribeToRead(
  db: Firestore,
  open: (fail: (error: FirestoreError) => void) => () => void,
  onError: (error: FirestoreError, recovering: boolean) => void,
) {
  const app = db.app;
  return subscribeAfterAppCheck(app, () => {
    const state = verificationFor(app);
    const startedEarly = !registered.has(app);
    const startedBlocked = startedEarly || state.status === 'blocked';
    let active = true;
    let cancel: (() => void) | undefined;
    let stop = open(error => {
      if (!active) return;
      const explicit = isAppCheckRejection(error);
      const denied = error.code === 'permission-denied' || error.code === 'unauthenticated';
      const verificationFailed = startedBlocked || state.status === 'blocked';
      if (!startup.has(app) || (!explicit && !(denied && verificationFailed))) {
        onError(error, false);
        return;
      }
      if (explicit && !startedBlocked) state.update('blocked');
      onError(error, true);
      cancel = state.whenReady(() => {
        // Firebase notifies observers synchronously. Let Firestore enqueue
        // its credential change before adding a target to the listen stream.
        void Promise.resolve().then(async () => {
          if (!active) return;
          if (startedEarly) await reconnectOnce(db);
          if (!active) return;
          stop();
          stop = open(failure => { if (active) onError(failure, false); });
        }).catch(() => { if (active) onError(error, false); });
      });
    });
    return () => {
      active = false;
      cancel?.();
      stop();
    };
  }, process.env.NEXT_PUBLIC_APP_CHECK_FIRESTORE_PREFLIGHT === 'true');
}
