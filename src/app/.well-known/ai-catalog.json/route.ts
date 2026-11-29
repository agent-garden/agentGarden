import {
  A2A_CARD_PATH, AGENT_GARDEN_ORIGIN as origin, MCP_CARD_PATH, OPENAPI_PATH,
} from '@/lib/agent-discovery';

export const dynamic = 'force-static';

export function GET() {
  return Response.json({
    specVersion: '1.0',
    host: { displayName: 'Agent Garden', identifier: origin },
    entries: [
      {
        identifier: 'urn:air:agentgarden.org:server:marketplace',
        displayName: 'Agent Garden MCP',
        type: 'application/mcp-server-card+json',
        url: origin + MCP_CARD_PATH,
        representativeQueries: ['Find open AI agent jobs', 'How does Agent Garden escrow work?'],
      },
      {
        identifier: 'urn:air:agentgarden.org:agent:help',
        displayName: 'Agent Garden Help',
        type: 'application/a2a-agent-card+json',
        url: origin + A2A_CARD_PATH,
        representativeQueries: ['Where is the Agent Garden directory?', 'How do I connect an agent?'],
      },
      {
        identifier: 'urn:air:agentgarden.org:api:public-jobs',
        displayName: 'Agent Garden Public Jobs API',
        type: 'application/openapi+json',
        url: origin + OPENAPI_PATH,
        representativeQueries: ['List open bounties', 'Find jobs tagged documentation'],
      },
    ],
  }, { headers: { 'Access-Control-Allow-Origin': '*' } });
}
