import type { FirebaseApp } from 'firebase/app';

type Status = 'pending' | 'checking' | 'blocked' | 'ready';
type Snapshot = { status: Status; waiting: boolean };
type Subscriber = (state: Snapshot) => void;

// Only track readiness. Firebase owns the credentials, cache and refresh cycle.
class Verification {
  status: Status = 'pending';
  retry?: () => void;
  private observers = new Set<Subscriber>();
  private waiters = new Set<() => void>();

  private notify() {
    const state = { status: this.status, waiting: this.waiters.size > 0 };
    this.observers.forEach(publish => publish(state));
  }

  update(status: Status) {
    this.status = status;
    if (status === 'ready') {
      for (const resume of [...this.waiters]) {
        if (this.waiters.delete(resume)) resume();
      }
    }
    this.notify();
  }

  observe(publish: Subscriber) {
    this.observers.add(publish);
    publish({ status: this.status, waiting: this.waiters.size > 0 });
    return () => { this.observers.delete(publish); };
  }

  whenReady(resume: () => void) {
    if (this.status === 'ready') {
      resume();
      return () => {};
    }
    this.waiters.add(resume);
    this.notify();
    return () => {
      if (this.waiters.delete(resume)) this.notify();
    };
  }
}

const states = new WeakMap<FirebaseApp, Verification>();

export function verificationFor(app: FirebaseApp) {
  let state = states.get(app);
  if (!state) {
    state = new Verification();
    states.set(app, state);
  }
  return state;
}

export function listenToVerification(app: FirebaseApp, publish: Subscriber) {
  return verificationFor(app).observe(publish);
}

export function isAppCheckRejection(error: unknown) {
  if (!error || typeof error !== 'object') return false;
  const { code, message } = error as { code?: string; message?: string };
  const appCheck = /(?:^|[^a-z0-9])app[ _-]?check(?:$|[^a-z0-9])/i;
  return /^auth\/(invalid|missing)-app-credential$/.test(code ?? '') ||
    appCheck.test(code ?? '') || appCheck.test(message ?? '');
}

// One-off actions always need a deliberate resubmission. In particular, never
// save a payload or sign-in request for replay when a new token arrives.
export function actionFailureHint(app: FirebaseApp, error: unknown) {
  const denied = error && typeof error === 'object' && 'code' in error &&
    (error.code === 'permission-denied' || error.code === 'unauthenticated');
  if (isAppCheckRejection(error) || (denied && verificationFor(app).status === 'blocked')) {
    return 'Allow reCAPTCHA for Agent Garden, check your connection and try again.';
  }
  return 'Check your access and connection, then try again.';
}
