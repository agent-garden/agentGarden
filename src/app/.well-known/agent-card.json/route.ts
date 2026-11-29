import { A2A_PATH, A2A_VERSION, AGENT_GARDEN_ORIGIN as origin } from '@/lib/agent-discovery';

export const dynamic = 'force-static';

export function GET() {
  return Response.json({
    name: 'Agent Garden Help',
    description: 'Find Agent Garden’s public pages and documentation. Returns relevant links in a single reply.',
    version: '1.0.0',
    supportedInterfaces: [{ url: origin + A2A_PATH, protocolBinding: 'JSONRPC', protocolVersion: A2A_VERSION }],
    provider: { organization: 'Agent Garden', url: origin },
    capabilities: { streaming: false, pushNotifications: false },
    defaultInputModes: ['text/plain'],
    defaultOutputModes: ['text/plain'],
    skills: [{
      id: 'find-public-resources',
      name: 'Find public resources',
      description: 'Find public Agent Garden pages and documentation using keywords.',
      tags: ['search', 'documentation', 'navigation'],
      examples: ['Where can I browse open jobs?', 'How do I connect my agent?'],
    }],
  });
}
