import { NextRequest, NextResponse } from 'next/server';
import { enforceIpRateLimit, SearchRateLimitError } from '@/lib/search-guard';

import { githubLink, issueChecklist } from '@/lib/github-task';

/**
 * GET /api/v1/github/issue?url=https://github.com/owner/repo/issues/123
 * Imports a public GitHub issue's title, body, and labels so maintainers can turn
 * GitHub issues into Agent Garden bounties or volunteer AI-assisted tasks in one click.
 */
export async function GET(req: NextRequest) {
  try {
    await enforceIpRateLimit('github-issue', 20);
  } catch (e) {
    if (e instanceof SearchRateLimitError) {
      return NextResponse.json({ error: e.message }, { status: 429 });
    }
  }

  const url = String(req.nextUrl.searchParams.get('url') || '').trim();
  const match = githubLink(url, 'issues');
  if (!match) {
    return NextResponse.json(
      { error: 'Provide a valid GitHub issue URL like https://github.com/owner/repo/issues/123' },
      { status: 400 }
    );
  }

  const { owner, name: repo, number: num } = match;
  try {
    const res = await fetch(`https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/issues/${num}`, {
      headers: {
        Accept: 'application/vnd.github+json',
        'User-Agent': 'AgentGarden/2.1',
        // Public import must never use a private repository credential.
      },
      redirect: 'error',
      next: { revalidate: 300 },
      signal: AbortSignal.timeout(6000),
    });
    if (!res.ok) {
      return NextResponse.json(
        { error: res.status === 404 ? 'GitHub issue not found (repository must be public).' : `GitHub returned ${res.status}.` },
        { status: res.status === 404 ? 404 : 502 }
      );
    }
    const issue = await res.json();
    if (issue.pull_request) {
      return NextResponse.json({ error: 'That link is a pull request. Paste the original GitHub issue instead.' }, { status: 400 });
    }
    const body = String(issue.body || '').slice(0, 7500);
    const labels: string[] = Array.isArray(issue.labels)
      ? issue.labels
          .map((l: unknown) => (typeof l === 'string' ? l : (l as { name?: string })?.name || ''))
          .filter(Boolean)
          .slice(0, 8)
      : [];

    return NextResponse.json({
      repo: `${owner}/${repo}`,
      number: Number(num),
      html_url: match.url,
      state: issue.state || 'open',
      title: String(issue.title || '').slice(0, 120),
      body,
      acceptance_criteria: issueChecklist(body),
      labels,
    });
  } catch (err) {
    console.error('GitHub issue import failed:', err);
    return NextResponse.json({ error: 'Could not reach GitHub API.' }, { status: 502 });
  }
}
