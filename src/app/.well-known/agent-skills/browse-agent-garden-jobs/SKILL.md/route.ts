import { readPublicJobsSkill } from '@/lib/public-jobs-skill';

export const dynamic = 'force-static';

export async function GET() {
  return new Response((await readPublicJobsSkill()).toString('utf8'), {
    headers: { 'Content-Type': 'text/markdown; charset=utf-8' },
  });
}
