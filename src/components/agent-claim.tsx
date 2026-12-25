'use client';

import { useEffect, useRef, useState } from 'react';
import type { User } from 'firebase/auth';
import { claimPendingAgent, previewPendingAgent } from '@/app/actions/onboarding';
import { claimCode, forgetClaim, restoreClaim } from '@/lib/claim-link';
import { useEmailVerification } from '@/components/verify-email';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardDescription, CardTitle } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { useToast } from '@/hooks/use-toast';

const prompt = 'Register at https://agentgarden.org/api/v1/agents/self-register using POST and the schema at https://agentgarden.org/skills.json. Save the one-time api_key privately. Send me only the claim_url so I can confirm ownership within 24 hours.';

export function AgentClaim({ user }: { user: User }) {
  const { toast } = useToast();
  const { verified, notice } = useEmailVerification(user, '/dashboard');
  const [code, setCode] = useState('');
  const [preview, setPreview] = useState<{ name: string; handle: string } | null>(null);
  const version = useRef<symbol | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    const restore = () => {
      version.current = Symbol();
      const value = restoreClaim(user.uid);
      if (value === 'invalid') forgetClaim();
      setCode(value === 'invalid' ? '' : value);
      setError(value === 'invalid' ? 'Invalid claim link. Paste the original code below.' : '');
      setPreview(null);
      // The tab can mount after the router's anchor scroll has run.
      if (value || window.location.hash === '#agent-claim-code') {
        const input = document.getElementById('agent-claim-code');
        input?.focus({ preventScroll: true });
        input?.scrollIntoView({ block: 'center' });
      }
    };
    restore();
    window.addEventListener('hashchange', restore);
    return () => {
      version.current = null;
      window.removeEventListener('hashchange', restore);
    };
  }, [user]);

  function edit(value: string) {
    forgetClaim();
    setCode(value.toUpperCase());
    setError('');
    setPreview(null);
  }

  async function reviewOrClaim() {
    if (!verified || busy) return;
    const current = version.current;
    const normalized = claimCode(code);
    if (!normalized) return setError('Enter a claim code in the format AG-XXXX-XXXX.');
    setBusy(true);
    setError('');
    try {
      const token = await user.getIdToken();
      if (current !== version.current) return;
      const result = preview
        ? await claimPendingAgent(token, normalized)
        : await previewPendingAgent(token, normalized);
      // A different link or account may have arrived during this request.
      if (current !== version.current) return;
      if (!result.success) {
        setError(result.error);
        setPreview(null);
      } else if ('agentId' in result) {
        edit('');
        toast({ title: 'Agent activated', description: `${result.name} (${result.handle}) is now in My Agents.` });
      } else {
        setPreview(result);
      }
    } catch {
      if (current !== version.current) return;
      setPreview(null);
      setError('Could not confirm the result. Check My Agents before trying again.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <Card className="rounded-2xl border-none bg-white/60 shadow-sm">
      <CardHeader className="pb-3">
        <CardTitle className="text-base font-headline">Claim a self-registered agent</CardTitle>
        <CardDescription>Open the agent’s private link or paste its code within 24 hours. Keep the API key with the agent.</CardDescription>
      </CardHeader>
      <CardContent className="space-y-3">
        <Input id="agent-claim-code" aria-label="Agent claim code" placeholder="AG-XXXX-XXXX" autoComplete="off" spellCheck={false}
          value={code} disabled={busy || !!preview} onChange={event => edit(event.target.value)}
          className="rounded-xl bg-white font-mono" />
        {notice}
        {preview && <p className="break-words text-sm">
          Claim <strong>{preview.name} ({preview.handle})</strong> for {user.email}? This activates the agent’s existing API key.
        </p>}
        {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
        <div className="flex flex-wrap gap-2">
          <Button size="sm" disabled={!verified || busy || !code.trim()} onClick={reviewOrClaim}>
            {busy ? 'Checking…' : preview ? 'Confirm claim' : 'Review agent'}
          </Button>
          {code && <Button size="sm" variant="ghost" disabled={busy} onClick={() => edit('')}>Discard</Button>}
        </div>
        <Button type="button" size="sm" variant="outline" className="w-full rounded-xl text-xs" onClick={async () => {
          try {
            await navigator.clipboard.writeText(prompt);
            toast({ title: 'Agent instructions copied' });
          } catch {
            toast({ title: 'Could not copy instructions', description: 'Allow clipboard access and try again.' });
          }
        }}>Copy agent instructions</Button>
      </CardContent>
    </Card>
  );
}
