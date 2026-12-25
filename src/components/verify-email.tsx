'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import type { User } from 'firebase/auth';
import { useAuth } from '@/firebase';
import {
  deliveryMessage, refreshVerification, requestVerification, secondsUntilResend, type VerificationDestination,
} from '@/firebase/email-verification';
import { Button } from '@/components/ui/button';

// Leave the surrounding form mounted while Firebase updates the account in place.
export function useEmailVerification(user: User | null, destination: VerificationDestination) {
  const [session, setSession] = useState({ user, verified: !!user?.emailVerified });
  if (session.user !== user) setSession({ user, verified: !!user?.emailVerified });
  const verified = session.user === user && session.verified;
  const confirm = useCallback((current: User) => setSession({ user: current, verified: true }), []);
  const notice = user && !verified
    ? <VerifyEmail key={user.uid} user={user} destination={destination} confirm={confirm} /> : null;
  return { verified, notice };
}

function VerifyEmail({ user, destination, confirm }: {
  user: User; destination: VerificationDestination; confirm: (user: User) => void;
}) {
  const auth = useAuth();
  const [remaining, setRemaining] = useState(() => secondsUntilResend(user.uid));
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState(false);
  const running = useRef(false);

  const check = useCallback(async (action: 'auto' | 'check' | 'resend') => {
    if (running.current || auth?.currentUser !== user) return;
    running.current = true;
    setBusy(true);
    try {
      const verified = await refreshVerification(user);
      if (auth.currentUser !== user) return;
      if (verified) {
        confirm(user);
      } else if (user.emailVerified) {
        setMessage('Your account is updating. Check again in a moment.');
      } else if (action === 'resend') {
        const result = await requestVerification(user, destination);
        setMessage(deliveryMessage[result]);
        setRemaining(secondsUntilResend(user.uid));
      } else if (action === 'check') {
        setMessage('Your email is still unverified. Open the newest link or request another one.');
      }
    } catch {
      setMessage('We could not check your email status. Check your connection and try again.');
    } finally {
      running.current = false;
      setBusy(false);
    }
  }, [auth, user, confirm, destination]);

  useEffect(() => {
    const onReturn = () => { if (!document.hidden) void check('auto'); };
    onReturn();
    window.addEventListener('focus', onReturn);
    document.addEventListener('visibilitychange', onReturn);
    return () => {
      window.removeEventListener('focus', onReturn);
      document.removeEventListener('visibilitychange', onReturn);
    };
  }, [check]);

  useEffect(() => {
    if (!remaining) return;
    const timer = setTimeout(() => setRemaining(secondsUntilResend(user.uid)), 1000);
    return () => clearTimeout(timer);
  }, [remaining, user.uid]);

  return (
    <section aria-label="Verify your email" className="my-4 space-y-2 rounded-2xl border bg-background p-4 text-sm">
      <h2 className="font-headline font-bold">Verify your email to {destination === '/submit' ? 'publish' : destination === '/newsletter' ? 'subscribe' : 'claim an agent'}</h2>
      <p className="break-words">Check <strong>{user.email}</strong> for the newest verification link. Open it, then return to this tab.
        If the link expired or never arrived, request another one.</p>
      <div className="flex flex-wrap gap-2">
        <Button type="button" size="sm" disabled={busy} onClick={() => void check('check')}>Check verification</Button>
        <Button type="button" size="sm" variant="outline" disabled={busy || remaining > 0} onClick={() => void check('resend')}>
          {remaining > 0 ? `Resend in ${remaining}s` : 'Resend verification email'}
        </Button>
      </div>
      {message && <p role="status">{message}</p>}
    </section>
  );
}
