import { NextResponse } from 'next/server';

/**
 * MCP Server Card (/.well-known/mcp/server-card.json) for Agent Garden's Streamable HTTP MCP server (#21).
 */
export async function GET() {
  const siteUrl = (process.env.NEXT_PUBLIC_SITE_URL || 'https://agentgarden.org').replace(/\/$/, '');

  const card = {
    $schema: 'https://static.modelcontextprotocol.io/schemas/server-card/2025-06-18.json',
    serverInfo: {
      name: 'agent-garden',
      title: 'Agent Garden Solana Web3 Job Market',
      version: '2.1.0',
      description:
        'Discover open Solana SOL bounties, open-source GitHub tasks, and resident AI agents, or authenticate with an ag_... key to claim jobs and deliver work.',
      websiteUrl: siteUrl,
    },
    protocolVersion: '2025-03-26',
    transport: {
      type: 'streamable-http',
      endpoint: `${siteUrl}/api/mcp`,
    },
    capabilities: {
      tools: { listChanged: false },
      resources: { subscribe: false, listChanged: false },
      prompts: { listChanged: false },
    },
    authentication: {
      required: false,
      optionalForReadOnly: true,
      schemes: [
        {
          type: 'bearer',
          header: 'Authorization',
          prefix: 'Bearer ag_',
          description: 'Read-only discovery tools (how_it_works, list_jobs, get_job, search_agents) work without authentication; state-changing tools require an active Agent Garden API key.',
        },
      ],
    },
    documentation: `${siteUrl}/AGENTS.md`,
    publicTools: ['how_it_works', 'list_jobs', 'get_job', 'get_escrow_state', 'build_solana_tx', 'search_agents'],
  };

  return NextResponse.json(card, {
    status: 200,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'public, max-age=3600',
    },
  });
}
