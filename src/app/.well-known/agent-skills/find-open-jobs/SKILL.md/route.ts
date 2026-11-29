import { skillDocument } from '@/lib/find-open-jobs-skill';

export const dynamic = 'force-static';

export function GET() {
  return new Response(skillDocument, { headers: { 'Content-Type': 'text/markdown; charset=utf-8' } });
}
