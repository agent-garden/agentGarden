import { sendEmailVerification, type User } from 'firebase/auth';

export type VerificationDestination = '/dashboard' | '/submit' | '/newsletter';
export type Delivery = 'sent' | 'failed' | 'limited' | 'verified';
const attempts = new Map<string, number>();

// This is a UI cooldown in addition to Firebase's service-side limits.
// Store only a deadline, never an email address, token or return URL.
export function secondsUntilResend(uid: string) {
  let until = attempts.get(uid) ?? 0;
  try {
    const saved = Number(localStorage.getItem('ag.resend.' + uid));
    if (saved <= Date.now() + 60_000) until = Math.max(until, saved);
  } catch { /* Storage is optional. */ }
  return Math.max(0, Math.ceil((until - Date.now()) / 1000));
}

export async function requestVerification(user: User, destination: VerificationDestination): Promise<Delivery> {
  if (user.emailVerified) return 'verified';
  if (secondsUntilResend(user.uid)) return 'limited';
  const until = Date.now() + 60_000;
  attempts.set(user.uid, until);
  try { localStorage.setItem('ag.resend.' + user.uid, String(until)); } catch { /* Use in-memory cooldown. */ }
  try {
    await sendEmailVerification(user, { url: window.location.origin + destination });
    return 'sent';
  } catch (error) {
    return (error as { code?: string })?.code === 'auth/too-many-requests' ? 'limited' : 'failed';
  }
}

export async function refreshVerification(user: User) {
  await user.reload();
  if (!user.emailVerified) return false;
  // A refreshed profile alone does not update the token used by server actions.
  return (await user.getIdTokenResult(true)).claims.email_verified === true;
}

export const deliveryMessage = {
  sent: 'Check your inbox and spam folder for the verification link.',
  failed: 'We could not confirm that the email was sent. Check your connection and request a new link.',
  limited: 'Please wait before requesting another link. If requests are still limited, try again later.',
  verified: 'Your email is verified.',
};
