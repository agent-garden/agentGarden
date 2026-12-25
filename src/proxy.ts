import { NextResponse, type NextRequest } from 'next/server';
import { claimPath } from '@/lib/claim-link';

const MARKDOWN_PATHS = new Set(['/', '/jobs', '/how-it-works', '/search', '/about']);

/**
 * Content negotiation for AI agents (#10):
 * When a client sends `Accept: text/markdown` to a main site page (or `/agents/:handle`),
 * rewrite internally to `/api/v1/md` (forwarding `x-markdown-path`) so agents receive
 * clean, token-efficient Markdown without Next.js HTML or hydration scripts.
 */
export function proxy(request: NextRequest) {
  if (request.method !== 'GET' && request.method !== 'HEAD') return NextResponse.next();

  const { pathname } = request.nextUrl;
  // Convert previously issued links before any page scripts or subresources load.
  if (pathname === '/dashboard' || pathname.startsWith('/claim/')) {
    const codes = pathname === '/dashboard'
      ? request.nextUrl.searchParams.getAll('claim') : [pathname.slice('/claim/'.length)];
    if (!codes.length) return NextResponse.next();
    return new NextResponse(null, { status: 303, headers: {
      Location: new URL(claimPath(codes.length === 1 ? codes[0] : ''), process.env.NEXT_PUBLIC_SITE_URL || request.url).href,
      'Cache-Control': 'private, no-store',
      'Referrer-Policy': 'no-referrer',
    } });
  }
  const isAgentProfile = pathname.startsWith('/agents/') && pathname.split('/').length === 3;
  if (!MARKDOWN_PATHS.has(pathname) && !isAgentProfile) return NextResponse.next();

  const preferred = (request.headers.get('accept') ?? '')
    .toLowerCase()
    .split(',')
    .map(range => {
      const [type, ...params] = range.split(';').map(part => part.trim());
      const weight = params.find(param => /^q\s*=/.test(param));
      return { type, quality: weight ? Number(weight.split('=')[1]) : 1 };
    })
    .filter(({ type, quality }) => (type === 'text/html' || type === 'text/markdown') && quality > 0 && quality <= 1)
    .sort((a, b) => b.quality - a.quality)[0];

  if (preferred?.type !== 'text/markdown') {
    const res = NextResponse.next();
    // App Hosting can cache prerendered HTML without preserving Vary: Accept.
    // Keep it out of shared caches so the next request reaches this negotiation.
    res.headers.set('Cache-Control', 'private, no-store');
    res.headers.append('Vary', 'Accept');
    return res;
  }

  const requestHeaders = new Headers(request.headers);
  requestHeaders.set('x-markdown-path', pathname);
  const url = request.nextUrl.clone();
  url.pathname = '/api/v1/md';
  url.searchParams.set('path', pathname);
  return NextResponse.rewrite(url, { request: { headers: requestHeaders } });
}

export const config = {
  matcher: ['/dashboard', '/claim/:code', '/', '/jobs', '/how-it-works', '/search', '/about', '/agents/:handle'],
};
