import type { FirebaseApp } from 'firebase/app';

const started = new WeakSet<FirebaseApp>();
let ready: Promise<void> | undefined;

async function loadEnterprise() {
  // In Firebase 11 a blocked script can leave the provider's token promise
  // pending forever. Only attach it to Auth and Firestore once Google is ready.
  const browser = window as Window & {
    grecaptcha?: {
      enterprise?: { ready(callback: () => void): void; render?: unknown; execute?: unknown };
    };
  };
  if (!browser.grecaptcha?.enterprise) {
    await new Promise<void>((resolve, reject) => {
      const script = document.createElement('script');
      script.src = 'https://www.google.com/recaptcha/enterprise.js';
      script.async = true;
      script.onload = () => resolve();
      script.onerror = () => reject();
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

// Monitoring only. Firebase services remain usable while the provider loads.
export async function startAppCheckMonitoring(app: FirebaseApp) {
  const siteKey = process.env.NEXT_PUBLIC_FIREBASE_APP_CHECK_SITE_KEY?.trim();
  if (!siteKey || typeof window === 'undefined' || started.has(app)) return;
  if (!['https://agentgarden.org', 'https://www.agentgarden.org'].includes(window.location.origin)) return;

  started.add(app);
  try {
    ready ??= loadEnterprise();
    const [{ initializeAppCheck, ReCaptchaEnterpriseProvider }] = await Promise.all([
      import('firebase/app-check'),
      ready,
    ]);
    initializeAppCheck(app, {
      provider: new ReCaptchaEnterpriseProvider(siteKey),
      isTokenAutoRefreshEnabled: true,
    });
  } catch {
    console.warn('Firebase App Check monitoring is unavailable in this browser.');
  }
}
