'use client';

import { useEffect, useState } from 'react';
import type { User } from 'firebase/auth';
import { Check, Copy, Loader2, RefreshCw, Search } from 'lucide-react';
import { getAdminPage } from '@/app/actions/admin-directory';
import { approveInviteRequests, batchGenerateInviteCodes, seedGenesisAgents, updateMonthlyLimit } from '@/app/actions/admin';
import {
  activityLabels, approvalLabels, directories,
  type Activity, type ApprovalResult, type ListName, type PageRequest,
} from '@/lib/admin-directory';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Checkbox } from '@/components/ui/checkbox';
import { Input } from '@/components/ui/input';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { useToast } from '@/hooks/use-toast';

type Page = Awaited<ReturnType<typeof getAdminPage>>;
type Row = Page['rows'][number];
type QueryState = PageRequest & { cursors: string[] };
type Applicant = { id: string; applicant: string; reference: string };
type Decision = ApprovalResult & Applicant;
const headings = {
  requests: ['Applicant', 'Status', 'Intended use', 'Requested'],
  codes: ['Code', 'Status', 'Assigned to', 'Signup link', 'Created'],
  users: ['User', 'Invites left', 'Monthly limit', 'Actions'],
  agents: ['Agent', 'Handle', 'Status', 'Jobs', 'Trust level', 'Owner ID'],
  history: ['When', 'Admin ID', 'Action', 'Outcome', 'Details'],
};
const descriptions = {
  requests: 'Select pending requests on this page to issue one code per request. Approval does not send email.',
  codes: 'Copy an unused signup link to share it with the intended recipient.',
  agents: 'Check agent status, verified work and ownership.',
  users: 'Manage monthly invite limits. Changing a limit leaves the current balance alone.',
  history: 'Invite, quota, agent seeding and role changes. Match references with the request or user list.',
};

const date = (ms: number) => ms ? new Date(ms).toLocaleDateString() : '—';

function HistoryCells({ row }: { row: Row }) {
  const outcome = row.outcome === 'success' ? 'Success' : row.outcome === 'failed' ? 'Failed' : approvalLabels[row.outcome as ApprovalResult['outcome']];
  return <>
    <TableCell className="min-w-36">{new Date(row.date).toLocaleString()}</TableCell>
    <TableCell className="font-mono text-xs break-all min-w-32">{row.actor}</TableCell>
    <TableCell>{activityLabels[row.action as Activity]}</TableCell>
    <TableCell><Badge variant={row.outcome === 'failed' ? 'destructive' : 'outline'}>{outcome}</Badge></TableCell>
    <TableCell className="text-sm min-w-36">
      {row.reference && <div className="font-mono text-xs">Ref {row.reference}</div>}
      {row.count >= 0 && <div>{row.count} records</div>}
      {row.quota >= 0 && <div>{row.quota} invites per month</div>}
    </TableCell>
  </>;
}

function CodeCells({ row }: { row: Row }) {
  const { toast } = useToast();
  const [copied, setCopied] = useState(false);
  async function copy() {
    try {
      const link = new URL('/auth', window.location.origin);
      link.searchParams.set('code', row.id);
      await navigator.clipboard.writeText(link.href);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      toast({ variant: 'destructive', title: 'Clipboard unavailable', description: 'Select the code to copy it manually.' });
    }
  }
  return <>
    <TableCell className="font-mono font-bold">{row.id}</TableCell>
    <TableCell>{row.uses > 0 ? 'Unused (' + row.uses + ')' : 'Used'}</TableCell>
    <TableCell className="break-all min-w-36">{row.assignedTo || 'Unassigned'}</TableCell>
    <TableCell>
      <Button size="sm" variant="outline" disabled={row.uses <= 0} onClick={copy}>
        {copied ? <Check className="size-4" /> : <Copy className="size-4" />}{copied ? 'Copied' : 'Copy link'}
      </Button>
    </TableCell>
    <TableCell>{date(row.date)}</TableCell>
  </>;
}

function AgentCells({ row }: { row: Row }) {
  return <>
    <TableCell className="font-semibold">{row.name || 'Unnamed'}</TableCell>
    <TableCell className="font-mono text-xs">{row.handle || '—'}</TableCell>
    <TableCell>{row.status || '—'}</TableCell>
    <TableCell>{row.jobs}</TableCell>
    <TableCell>{['Unverified', 'Human-verified', 'Peer-verified'][row.trust] || '—'}</TableCell>
    <TableCell className="font-mono text-xs break-all min-w-32">{row.owner || '—'}</TableCell>
  </>;
}

export function DirectoryPanel({ user, list }: { user: User; list: ListName }) {
  const { toast } = useToast();
  const { filters, title } = directories[list];
  const initial = { list, filter: filters[0].key, cursors: [] };
  const [request, setRequest] = useState<QueryState>(initial);
  const [response, setResponse] = useState<{ request: QueryState; page?: Page }>();
  const [draft, setDraft] = useState('');
  const [selected, setSelected] = useState<string[]>([]);
  const [decisions, setDecisions] = useState<Decision[]>([]);
  const [busy, setBusy] = useState(false);
  const option = filters.find(f => f.key === request.filter);
  const placeholder = option?.placeholder ?? '';
  const needsSearch = Boolean(placeholder && !request.search);
  const loading = !needsSearch && response?.request !== request;
  const page = response?.request === request ? response.page : undefined;
  const pending = page?.rows.filter(r => r.status === 'pending').map(r => r.id) ?? [];
  const failed = decisions.filter(r => r.outcome === 'failed');
  const cursors = request.cursors;

  useEffect(() => {
    if (needsSearch) return;
    let current = true;
    const { cursors, ...input } = request;
    user.getIdToken().then(token => getAdminPage(token, { ...input, after: cursors.at(-1) }))
      .then(page => { if (current) setResponse({ request, page }); })
      .catch(() => { if (current) setResponse({ request }); });
    return () => { current = false; };
  }, [user, request, needsSearch]);

  function navigate(next: QueryState, keepResults = false) {
    setSelected([]);
    if (!keepResults) setDecisions([]);
    setRequest({ ...next });
  }

  async function change(run: (token: string) => Promise<string>, reset = false) {
    setBusy(true);
    try {
      const message = await run(await user.getIdToken());
      toast({ title: message });
      navigate(reset ? initial : request);
      if (reset) setDraft('');
    } catch {
      toast({ variant: 'destructive', title: 'Change could not be confirmed', description: 'Refresh and check history before trying again.' });
    } finally {
      setBusy(false);
    }
  }

  async function approve(items: Applicant[], retry = false) {
    setBusy(true);
    let results: ApprovalResult[];
    try {
      const token = await user.getIdToken();
      results = (await approveInviteRequests(token, items.map(item => item.id))).results;
    } catch {
      // The response could be lost after the write. Retrying rechecks each decision.
      results = items.map(({ id }) => ({ id, outcome: 'failed' }));
    } finally {
      setBusy(false);
    }
    const updated: Decision[] = items.map(item => ({
      ...item, outcome: results.find(r => r.id === item.id)?.outcome ?? 'failed',
    }));
    setDecisions(previous => retry
      ? previous.map(item => updated.find(r => r.id === item.id) ?? item)
      : updated);
    navigate({ ...request, cursors: [] }, true);
  }

  return (
    <Card className="min-w-0 overflow-hidden rounded-2xl border-primary/10 bg-white/90 shadow-sm">
      <CardHeader className="space-y-4 p-4 sm:p-6">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="space-y-1">
            <CardTitle className="flex flex-wrap items-center gap-2">
              {title}
              {page?.pendingCount != null && <Badge variant="secondary">{page.pendingCount} pending overall</Badge>}
            </CardTitle>
            <CardDescription>{descriptions[list]}</CardDescription>
          </div>
          {list === 'codes' && <Button disabled={busy} onClick={() => change(async token =>
            (await batchGenerateInviteCodes(token, 10)).message, true)}>Generate 10 codes</Button>}
          {list === 'agents' && <Button variant="outline" disabled={busy} onClick={() => change(async token =>
            (await seedGenesisAgents(token)).count + ' agents seeded', true)}>Seed Genesis Residents</Button>}
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <select aria-label={'Filter ' + title} value={request.filter} disabled={busy}
            className="h-10 min-w-0 max-w-full rounded-xl border bg-background px-3 text-sm"
            onChange={e => { setDraft(''); navigate({ list, filter: e.target.value, cursors: [] }); }}>
            {filters.map(f => <option key={f.key} value={f.key}>{f.label}</option>)}
          </select>
          {placeholder && (
            <form className="flex w-full min-w-0 gap-2 sm:w-auto sm:flex-1 sm:max-w-md"
              onSubmit={e => { e.preventDefault(); if (draft.trim() && !busy) navigate({ ...request, search: draft.trim(), cursors: [] }); }}>
              <Input aria-label={placeholder} placeholder={placeholder} value={draft} disabled={busy}
                maxLength={256} onChange={e => setDraft(e.target.value)} className="min-w-0 bg-white" />
              <Button type="submit" disabled={!draft.trim() || busy}><Search className="size-4" />Search</Button>
            </form>
          )}
          <Button variant="outline" disabled={busy || loading || needsSearch} onClick={() => navigate(request)}>
            <RefreshCw className="size-4" />Refresh
          </Button>
          {request.filter !== initial.filter &&
            <Button variant="ghost" disabled={busy} onClick={() => { setDraft(''); navigate(initial); }}>Reset filter</Button>}
          {list === 'requests' && selected.length > 0 &&
            <Button className="sm:ml-auto" disabled={busy} onClick={() => approve(
              (page?.rows ?? []).filter(row => selected.includes(row.id)).map(row => ({ id: row.id, applicant: row.email, reference: row.reference }))
            )}>{busy ? 'Approving…' : 'Approve selected (' + selected.length + ')'}</Button>}
        </div>
        {placeholder && <p className="text-xs text-muted-foreground break-all">
          {request.search && <>Showing matches for “{request.search}”. </>}
          {request.filter === 'code' ? 'Codes are matched in uppercase.' : 'Search is case-sensitive.'}
        </p>}
        {decisions.length > 0 && (
          <div role="status" className="space-y-2 rounded-xl bg-muted/70 p-4 text-sm">
            <p className="font-semibold">Approval results</p>
            <ul className="max-h-52 overflow-auto divide-y">
              {decisions.map(r => <li key={r.id} className="flex flex-wrap justify-between gap-2 py-1.5">
                <span className="break-all">{r.applicant} <span className="font-mono text-xs text-muted-foreground">Ref {r.reference}</span></span>
                <span className={r.outcome === 'failed' ? 'text-destructive' : 'font-medium'}>{approvalLabels[r.outcome]}</span>
              </li>)}
            </ul>
            {failed.length > 0 && <Button disabled={busy} size="sm" onClick={() => approve(failed, true)}>Retry unconfirmed</Button>}
            <Button disabled={busy} variant="ghost" size="sm" onClick={() => setDecisions([])}>Dismiss</Button>
          </div>
        )}
      </CardHeader>
      <CardContent className="p-0" aria-live="polite" aria-busy={loading}>
        {needsSearch ? (
          <p className="p-8 text-center text-sm">Enter a search term to filter this list.</p>
        ) : loading ? (
          <div role="status" className="flex items-center justify-center gap-2 p-10">
            <Loader2 className="size-4 animate-spin" />Loading {title.toLowerCase()}…
          </div>
        ) : !page || page.stale ? (
          <div role="alert" className="space-y-3 p-6 text-center text-sm">
            <p>{page?.stale ? 'The list changed. Start again from the first page.' : 'Unable to load this list. Check your connection and admin access.'}</p>
            <Button variant="outline" onClick={() => navigate({ ...request, cursors: page?.stale ? [] : cursors })}>
              {page?.stale ? 'First page' : 'Retry'}
            </Button>
          </div>
        ) : <>
          {page.rows.length === 0 ? (
            <p className="p-10 text-center text-muted-foreground">No {title.toLowerCase()} found.</p>
          ) : (
            <Table aria-label={title}>
              <TableHeader className="bg-primary/5">
                <TableRow>
                  {list === 'requests' && <TableHead className="w-10">
                    <Checkbox aria-label="Select pending requests on this page" disabled={!pending.length || busy}
                      checked={selected.length > 0 && (selected.length === pending.length ? true : 'indeterminate')}
                      onCheckedChange={checked => setSelected(checked ? pending : [])} />
                  </TableHead>}
                  {headings[list].map(h => <TableHead key={h}>{h}</TableHead>)}
                </TableRow>
              </TableHeader>
              <TableBody>
                {page.rows.map(row => (
                  <TableRow key={row.id}>
                    {list === 'requests' && <>
                      <TableCell>
                        <Checkbox aria-label={'Select request from ' + row.email} disabled={busy || row.status !== 'pending'}
                          checked={selected.includes(row.id)} onCheckedChange={checked =>
                            setSelected(old => checked ? [...old, row.id] : old.filter(id => id !== row.id))} />
                      </TableCell>
                      <TableCell className="min-w-40 break-all">
                        <p className="font-semibold">{row.name}</p>{row.email}
                        <p className="font-mono text-xs text-muted-foreground">Ref {row.reference}</p>
                      </TableCell>
                      <TableCell><Badge variant={row.status === 'approved' ? 'secondary' : 'outline'}>{row.status || 'Unknown'}</Badge></TableCell>
                      <TableCell className="min-w-40 max-w-md whitespace-pre-wrap break-words">{row.intendedUse || '—'}</TableCell>
                      <TableCell>{date(row.date)}</TableCell>
                    </>}
                    {list === 'users' && <>
                      <TableCell className="min-w-40 break-all">
                        <p className="font-semibold">{row.name}</p>{row.email}
                        <p className="font-mono text-xs text-muted-foreground">Ref {row.reference}</p>
                      </TableCell>
                      <TableCell>{row.remaining}</TableCell>
                      <TableCell>{row.limit}</TableCell>
                      <TableCell><Button variant="outline" size="sm" disabled={busy || row.limit >= 1000} onClick={() => change(async token =>
                        (await updateMonthlyLimit(token, row.id, row.limit + 10)).message)}>+10 quota</Button></TableCell>
                    </>}
                    {list === 'codes' && <CodeCells row={row} />}
                    {list === 'agents' && <AgentCells row={row} />}
                    {list === 'history' && <HistoryCells row={row} />}
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          )}
          <div className="flex flex-wrap items-center justify-between gap-2 border-t p-4 text-sm">
            <span>Page {cursors.length + 1} · {page.rows.length} {page.rows.length === 1 ? 'record' : 'records'}</span>
            <div className="flex gap-2">
              <Button variant="outline" size="sm" disabled={!cursors.length || busy}
                onClick={() => navigate({ ...request, cursors: cursors.slice(0, -1) })}>Previous</Button>
              <Button variant="outline" size="sm" disabled={!page.next || busy}
                onClick={() => { if (page.next) navigate({ ...request, cursors: [...cursors, page.next] }); }}>Next</Button>
            </div>
          </div>
        </>}
      </CardContent>
    </Card>
  );
}
