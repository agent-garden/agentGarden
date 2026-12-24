import type { FirebaseApp } from 'firebase/app';
import type { AppCheckToken, ReCaptchaEnterpriseProvider } from 'firebase/app-check';

const startup = new WeakMap<FirebaseApp, Promise<void>>();
const startupTimeoutMs = 5_000;
const retryIntervalMs = 30_000;
const tokenTimeoutMs = 10_000;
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

    override async getToken() {
      if (Date.now() < this.retryAfter) throw new Error('App Check request cooling down');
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
  let current: Promise<void> | undefined;
  let retryAfter = 0;
  let scheduled: ReturnType<typeof setTimeout> | undefined;

  function stopRecovery() {
    clearTimeout(scheduled);
    scheduled = undefined;
    window.removeEventListener('online', retry);
    window.removeEventListener('focus', retry);
    document.removeEventListener('visibilitychange', retry);
  }

  function retry() {
    if (document.hidden) return;
    const remaining = retryAfter - Date.now();
    if (remaining > 0) {
      // Remember a reconnect during cooldown without polling blocked clients.
      scheduled ??= setTimeout(() => {
        scheduled = undefined;
        retry();
      }, remaining);
      return;
    }
    stopRecovery();
    retryAfter = Date.now() + retryIntervalMs;
    if (ready === current) ready = undefined;
    void attempt();
  }

  function allowRecovery() {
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
      sdk.initializeAppCheck(app, {
        provider: monitoringProvider(sdk.ReCaptchaEnterpriseProvider, siteKey),
        isTokenAutoRefreshEnabled: true,
      });
      stopRecovery();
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

  // Release monitoring-mode reads once. A later retry only registers App Check
  // for future requests and never replays a sign-in, subscription or write.
  const pending = new Promise<void>(resolve => monitor(app, siteKey, resolve));
  startup.set(app, pending);
  return pending;
}

export function subscribeAfterAppCheck(app: FirebaseApp, subscribe: () => () => void) {
  const pending = startAppCheckMonitoring(app);
  if (!pending) return subscribe();

  let cancelled = false;
  let unsubscribe: (() => void) | undefined;
  void pending.then(() => {
    if (!cancelled) unsubscribe = subscribe();
  });
  return () => {
    cancelled = true;
    unsubscribe?.();
    unsubscribe = undefined;
  };
}
