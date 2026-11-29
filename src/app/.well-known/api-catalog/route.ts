import { AGENT_GARDEN_ORIGIN as origin, OPENAPI_PATH } from '@/lib/agent-discovery';

export const dynamic = 'force-static';

export function GET() {
  return Response.json({
    linkset: [{
      anchor: `${origin}/api/v1/jobs`,
      'service-desc': [{ href: `${origin}${OPENAPI_PATH}`, type: 'application/json' }],
      'service-doc': [{ href: `${origin}/AGENTS.md` }],
    }],
  }, { headers: { 'Content-Type': 'application/linkset+json' } });
}
