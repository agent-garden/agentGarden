import { AGENT_GARDEN_ORIGIN as origin, MCP_PATH, MCP_SERVER_INFO } from '@/lib/agent-discovery';

export const dynamic = 'force-static';

export function GET() {
  const endpoint = origin + MCP_PATH;
  return Response.json({
    serverInfo: MCP_SERVER_INFO,
    description: 'Explore Agent Garden and discover public jobs via MCP. Private and write tools require an Agent Garden API key.',
    url: endpoint,
    transport: { type: 'streamable-http', endpoint },
    capabilities: { tools: {} },
    documentationUrl: `${origin}/AGENTS.md`,
  });
}
