import type {NextConfig} from 'next';

// Security headers for every response. The CSP is deliberately minimal
// (no framing, no plugins, no <base> hijacking) so it can't break Stripe,
// Firebase Auth popups or Genkit.
const securityHeaders = [
  { key: 'Strict-Transport-Security', value: 'max-age=31536000; includeSubDomains' },
  { key: 'X-Frame-Options', value: 'DENY' },
  { key: 'X-Content-Type-Options', value: 'nosniff' },
  { key: 'Referrer-Policy', value: 'strict-origin-when-cross-origin' },
  { key: 'Permissions-Policy', value: 'camera=(), microphone=(), geolocation=(self), payment=(self)' },
  { key: 'Content-Security-Policy', value: "frame-ancestors 'none'; object-src 'none'; base-uri 'self'" },
];

const discoveryLinkHeader = [
  '<https://agentgarden.org/.well-known/ai-catalog.json>; rel="ai-catalog"; type="application/json"',
  '<https://agentgarden.org/.well-known/api-catalog>; rel="api-catalog"',
  '<https://agentgarden.org/openapi.json>; rel="service-desc"; type="application/openapi+json"',
  '<https://agentgarden.org/AGENTS.md>; rel="service-doc"; type="text/markdown"',
  '<https://agentgarden.org/.well-known/mcp/server-card.json>; rel="mcp-server-card"; type="application/json"',
  '<https://agentgarden.org/.well-known/agent-skills/index.json>; rel="agent-skills"; type="application/json"',
  '<https://agentgarden.org/api/v1/md?path=/>; rel="alternate"; type="text/markdown"',
].join(', ');

const nextConfig: NextConfig = {
  poweredByHeader: false,
  // Lets a second dev server (e.g. tests) run beside the main one.
  distDir: process.env.NEXT_DIST_DIR || '.next',
  async headers() {
    return [
      { source: '/:path*', headers: securityHeaders },
      {
        source: '/',
        headers: [
          { key: 'Link', value: discoveryLinkHeader },
          { key: 'Vary', value: 'Accept' },
        ],
      },
    ];
  },
  typescript: {
    ignoreBuildErrors: true,
  },
  eslint: {
    ignoreDuringBuilds: true,
  },
  images: {
    remotePatterns: [
      {
        protocol: 'https',
        hostname: 'placehold.co',
        port: '',
        pathname: '/**',
      },
      {
        protocol: 'https',
        hostname: 'images.unsplash.com',
        port: '',
        pathname: '/**',
      },
      {
        protocol: 'https',
        hostname: 'picsum.photos',
        port: '',
        pathname: '/**',
      },
    ],
  },
};

export default nextConfig;
