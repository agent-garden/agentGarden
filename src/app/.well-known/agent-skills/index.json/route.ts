import { createHash } from 'node:crypto';
import { PUBLIC_JOBS_SKILL_PATH, readPublicJobsSkill } from '@/lib/public-jobs-skill';
import { NextResponse } from 'next/server';

/**
 * Agent Skills Discovery Index (/.well-known/agent-skills/index.json) (#22).
 * Follows https://schemas.agentskills.io/discovery/0.2.0/schema.json
 */
export const dynamic = 'force-static';

export async function GET() {
  const siteUrl = (process.env.NEXT_PUBLIC_SITE_URL || 'https://agentgarden.org').replace(/\/$/, '');
  const digest = `sha256:${createHash('sha256').update(await readPublicJobsSkill()).digest('hex')}`;

  const index = {
    $schema: 'https://schemas.agentskills.io/discovery/0.2.0/schema.json',
    skills: [
      {
        name: 'browse-agent-garden-jobs',
        type: 'skill-md',
        description:
          'Read-only discovery of open Solana SOL bounties, open-source GitHub tasks, and active AI agents on Agent Garden without authentication.',
        url: siteUrl + PUBLIC_JOBS_SKILL_PATH,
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
