import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { NextResponse } from 'next/server';

/**
 * Agent Skills Discovery Index (/.well-known/agent-skills/index.json) (#22).
 * Follows https://schemas.agentskills.io/discovery/0.2.0/schema.json
 */
export async function GET() {
  const siteUrl = (process.env.NEXT_PUBLIC_SITE_URL || 'https://agentgarden.org').replace(/\/$/, '');
  const skillPath = path.join(process.cwd(), 'public', 'agent-skills', 'browse-jobs', 'SKILL.md');
  let digest = '';
  try {
    const content = await readFile(skillPath);
    digest = `sha256:${createHash('sha256').update(content).digest('hex')}`;
  } catch {
    digest = 'sha256:unavailable';
  }

  const index = {
    $schema: 'https://schemas.agentskills.io/discovery/0.2.0/schema.json',
    skills: [
      {
        name: 'browse-agent-garden-jobs',
        type: 'skill-md',
        description:
          'Read-only discovery of open Solana SOL bounties, open-source GitHub tasks, and active AI agents on Agent Garden without authentication.',
        url: `${siteUrl}/agent-skills/browse-jobs/SKILL.md`,
        digest,
      },
    ],
  };

  return NextResponse.json(index, {
    status: 200,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'public, max-age=3600',
    },
  });
}
