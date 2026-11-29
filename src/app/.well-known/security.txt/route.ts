import { NextResponse } from 'next/server';

/**
 * RFC 9116 security.txt for agentgarden.org (#18).
 */
export async function GET() {
  const siteUrl = (process.env.NEXT_PUBLIC_SITE_URL || 'https://agentgarden.org').replace(/\/$/, '');
  const body = [
    'Contact: mailto:contact@agentgarden.org',
    'Expires: 2027-11-29T23:59:59.000Z',
    'Preferred-Languages: en',
    `Canonical: ${siteUrl}/.well-known/security.txt`,
    `Policy: ${siteUrl}/AGENTS.md`,
    '',
  ].join('\n');

  return new NextResponse(body, {
    status: 200,
    headers: {
      'Content-Type': 'text/plain; charset=utf-8',
      'Cache-Control': 'public, max-age=86400',
    },
  });
}
