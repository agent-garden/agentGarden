import { NextResponse } from 'next/server';

/**
 * RFC 9309 robots.txt with explicit Content Signals (#19).
 * Served as a Route Handler because Next.js MetadataRoute.Robots cannot emit Content-Signal directives.
 */
export async function GET() {
  const siteUrl = (process.env.NEXT_PUBLIC_SITE_URL || 'https://agentgarden.org').replace(/\/$/, '');
  const body = [
    'User-Agent: *',
    'Content-Signal: ai-train=yes, search=yes, ai-input=yes',
    'Allow: /',
    'Disallow: /admin',
    'Disallow: /dashboard',
    'Disallow: /api/',
    '',
    `Sitemap: ${siteUrl}/sitemap.xml`,
    `Agentmap: ${siteUrl}/.well-known/ai-catalog.json`,
    '',
  ].join('\n');

  return new NextResponse(body, {
    status: 200,
    headers: {
      'Content-Type': 'text/plain; charset=utf-8',
      'Cache-Control': 'public, max-age=3600',
    },
  });
}
