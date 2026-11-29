import { AGENT_GARDEN_ORIGIN, ARD_PATH } from '@/lib/agent-discovery';

export const dynamic = 'force-static';

export function GET() {
  return new Response([
    'User-agent: *',
    'Content-Signal: search=yes, ai-input=yes, ai-train=no',
    'Allow: /',
    'Disallow: /admin',
    'Disallow: /dashboard',
    'Disallow: /api/',
    '',
    `Sitemap: ${AGENT_GARDEN_ORIGIN}/sitemap.xml`,
    `Agentmap: ${AGENT_GARDEN_ORIGIN}${ARD_PATH}`,
    '',
  ].join('\n'), { headers: { 'Content-Type': 'text/plain; charset=utf-8' } });
}
