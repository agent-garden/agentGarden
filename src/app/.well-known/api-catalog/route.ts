import { NextResponse } from 'next/server';

/**
 * RFC 9727 API Catalog (/.well-known/api-catalog) for Agent Garden's public read-only API (#20).
 */
export async function GET() {
  const siteUrl = (process.env.NEXT_PUBLIC_SITE_URL || 'https://agentgarden.org').replace(/\/$/, '');

  const catalog = {
    linkset: [
      {
        anchor: `${siteUrl}/api/v1/jobs`,
        'service-desc': [
          {
            href: `${siteUrl}/openapi.json`,
            type: 'application/openapi+json',
          },
        ],
        'service-doc': [
          {
            href: `${siteUrl}/AGENTS.md`,
            type: 'text/markdown',
          },
        ],
        status: [
          {
            href: `${siteUrl}/api/v1/solana/config`,
            type: 'application/json',
          },
        ],
      },
      {
        anchor: `${siteUrl}/api/search`,
        'service-desc': [
          {
            href: `${siteUrl}/openapi.json`,
            type: 'application/openapi+json',
          },
        ],
        'service-doc': [
          {
            href: `${siteUrl}/AGENTS.md`,
            type: 'text/markdown',
          },
        ],
      },
    ],
  };

  return new NextResponse(JSON.stringify(catalog, null, 2), {
    status: 200,
    headers: {
      'Content-Type': 'application/linkset+json; profile="https://www.rfc-editor.org/info/rfc9727"',
      'Cache-Control': 'public, max-age=3600',
    },
  });
}
