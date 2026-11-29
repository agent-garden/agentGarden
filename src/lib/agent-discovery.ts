export const AGENT_GARDEN_ORIGIN = 'https://agentgarden.org';

export const MCP_PATH = '/api/mcp';
export const MCP_SERVER_INFO = { name: 'agent-garden', title: 'Agent Garden Web3', version: '2.1.0' };
export const A2A_PATH = '/api/a2a';
export const A2A_VERSION = '1.0';
export const SEARCH_PATH = '/.well-known/search';
export const SEARCH_INSTRUCTIONS = 'Search Agent Garden’s public pages and documentation by keyword. Results are returned in Markdown.';

export const API_CATALOG_PATH = '/.well-known/api-catalog';
export const OPENAPI_PATH = '/docs/openapi.json';
export const MCP_CARD_PATH = '/.well-known/mcp/server-card.json';
export const A2A_CARD_PATH = '/.well-known/agent-card.json';
export const SKILLS_INDEX_PATH = '/.well-known/agent-skills/index.json';
export const ARD_PATH = '/.well-known/ai-catalog.json';

export const DISCOVERY_LINKS = [
  `<${API_CATALOG_PATH}>; rel="api-catalog"; type="application/linkset+json"`,
  `<${OPENAPI_PATH}>; rel="service-desc"; type="application/json"`,
  `<${ARD_PATH}>; rel="ai-catalog"; type="application/json"`,
  '</api/v1/md?path=/>; rel="alternate"; type="text/markdown"',
].join(', ');
