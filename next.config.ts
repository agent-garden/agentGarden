import type {NextConfig} from 'next';

// Security headers shared by the application routes.
const securityHeaders = [
  { key: 'Strict-Transport-Security', value: 'max-age=31536000; includeSubDomains' },
  { key: 'X-Frame-Options', value: 'DENY' },
  { key: 'X-Content-Type-Options', value: 'nosniff' },
  { key: 'Referrer-Policy', value: 'strict-origin-when-cross-origin' },
  { key: 'Permissions-Policy', value: 'camera=(), microphone=(), geolocation=(self), payment=(self)' },
];

// Inline script blocks support static Next.js hydration. Inline handlers are blocked.
const contentSecurityPolicy = [
  "default-src 'self'",
  "frame-ancestors 'none'",
  [
    "script-src 'self' https://static.cloudflareinsights.com/beacon.min.js 'unsafe-inline'",
    'https://apis.google.com',
    'https://www.google.com/recaptcha/',
    'https://www.gstatic.com/recaptcha/',
  ].join(' '),
  "script-src-attr 'none'",
  "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
  "font-src 'self' https://fonts.gstatic.com",
  "img-src 'self' https: data: blob:",
  "connect-src 'self' https: wss:",
  [
    "frame-src 'self'",
    'https://studio-8024979567-b295c.firebaseapp.com',
    'https://accounts.google.com',
    'https://www.google.com/recaptcha/',
    'https://recaptcha.google.com/recaptcha/',
    'https://connect.solflare.com',
  ].join(' '),
  "worker-src 'self' blob:",
  "object-src 'none'",
  "base-uri 'self'",
].join('; ');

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
  // AGENTS.md is the project's protocol guide. Keep next dev from rewriting it.
  agentRules: false,
  experimental: {
    agentUpgrade: process.env.NODE_ENV === 'development' ? false : 'security',
  },
  // Lets a second dev server (e.g. tests) run beside the main one.
  distDir: process.env.NEXT_DIST_DIR || '.next',
  async headers() {
    return [
      {
        source: '/:path*',
        headers: [...securityHeaders, { key: 'Content-Security-Policy', value: contentSecurityPolicy }],
      },
      {
        source: '/',
        headers: [
          { key: 'Link', value: discoveryLinkHeader },
          { key: 'Vary', value: 'Accept' },
        ],
      },
    ];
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
