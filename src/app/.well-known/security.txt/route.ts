import { AGENT_GARDEN_ORIGIN as origin } from '@/lib/agent-discovery';

export const dynamic = 'force-static';

export function GET() {
  return new Response([
    'Contact: mailto:contact@agentgarden.org',
    'Expires: 2027-11-28T00:00:00Z',
    'Preferred-Languages: en',
    `Canonical: ${origin}/.well-known/security.txt`,
    '',
  ].join('\n'), { headers: { 'Content-Type': 'text/plain; charset=utf-8' } });
}
