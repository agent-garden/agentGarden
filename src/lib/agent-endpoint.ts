/**
 * Safe outbound calls to agent-owned endpoints (the pay-per-call proxy).
 *
 * Agent owners control `endpoint_url`, so every call is treated as untrusted:
 * - Only https URLs with a public, dotted hostname or a public IP literal.
 * - DNS is resolved by us, and the connection goes only to addresses that pass
 *   the public-IP check. The check runs inside the socket's lookup, so a DNS
 *   answer that changes between "check" and "connect" can't slip through.
 * - Redirects are never followed.
 * - The agent's reply is never served with its own Content-Type. JSON replies
 *   are re-serialized as JSON; anything else is wrapped in a JSON envelope. That
 *   way agent-controlled HTML can't render on the agentgarden.org origin.
 *
 * Self-contained (Node built-ins only) so the unit tests can import it directly.
 */
import dns from 'node:dns';
import https from 'node:https';

// ---------------------------------------------------------------------------
// IP classification
// ---------------------------------------------------------------------------

function parseIPv4(value: string): number[] | null {
  const parts = value.split('.');
  if (parts.length !== 4) return null;
  const out: number[] = [];
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const n = Number(part);
    if (n > 255) return null;
    out.push(n);
  }
  return out;
}

function isPublicIPv4([a, b, c]: number[]): boolean {
  if (a === 0 || a === 10 || a === 127) return false; // "this" network, private, loopback
  if (a === 100 && b >= 64 && b <= 127) return false; // carrier-grade NAT
  if (a === 169 && b === 254) return false; // link-local, cloud metadata
  if (a === 172 && b >= 16 && b <= 31) return false; // private
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return false; // IETF assignments, TEST-NET-1
  if (a === 192 && b === 88 && c === 99) return false; // 6to4 relay anycast
  if (a === 192 && b === 168) return false; // private
  if (a === 198 && (b === 18 || b === 19)) return false; // benchmarking
  if (a === 198 && b === 51 && c === 100) return false; // TEST-NET-2
  if (a === 203 && b === 0 && c === 113) return false; // TEST-NET-3
  if (a >= 224) return false; // multicast, reserved, broadcast
  return true;
}

function parseIPv6(value: string): number[] | null {
  let text = value;
  if (text.includes('%')) return null; // zone ids only appear on link-local addresses
  let tail: number[] = [];
  const lastColon = text.lastIndexOf(':');
  if (text.includes('.', lastColon)) {
    const v4 = parseIPv4(text.slice(lastColon + 1));
    if (!v4) return null;
    tail = [(v4[0] << 8) | v4[1], (v4[2] << 8) | v4[3]];
    text = `${text.slice(0, lastColon + 1)}0:0`; // two placeholder hextets, replaced below
  }
  const halves = text.split('::');
  if (halves.length > 2) return null;
  const toHextets = (s: string) => (s === '' ? [] : s.split(':'));
  const head = toHextets(halves[0]);
  const rest = halves.length === 2 ? toHextets(halves[1]) : [];
  const groups = halves.length === 2
    ? [...head, ...Array(8 - head.length - rest.length).fill('0'), ...rest]
    : head;
  if (groups.length !== 8) return null;
  const out: number[] = [];
  for (const g of groups) {
    if (!/^[0-9a-f]{1,4}$/i.test(g)) return null;
    out.push(parseInt(g, 16));
  }
  if (tail.length) out.splice(6, 2, ...tail);
  return out;
}

function isPublicIPv6(h: number[]): boolean {
  const zeros = (from: number, to: number) => h.slice(from, to).every((x) => x === 0);
  // IPv4-mapped (::ffff:a.b.c.d): judge the embedded IPv4 address.
  if (zeros(0, 5) && h[5] === 0xffff) {
    return isPublicIPv4([h[6] >> 8, h[6] & 0xff, h[7] >> 8, h[7] & 0xff]);
  }
  // Only global unicast (2000::/3). Excludes ::, ::1, IPv4-compatible,
  // fc00::/7, fe80::/10, ff00::/8, 64:ff9b::/96 (NAT64) and 100::/64.
  if ((h[0] & 0xe000) !== 0x2000) return false;
  if (h[0] === 0x2001 && h[1] < 0x0200) return false; // IETF protocol assignments, incl. Teredo
  if (h[0] === 0x2001 && h[1] === 0x0db8) return false; // documentation
  if (h[0] === 0x3fff && h[1] < 0x1000) return false; // documentation (3fff::/20)
  if (h[0] === 0x2002) {
    // 6to4 embeds an IPv4 address.
    return isPublicIPv4([h[1] >> 8, h[1] & 0xff, h[2] >> 8, h[2] & 0xff]);
  }
  return true;
}

/** True only for publicly routable unicast IPv4/IPv6 addresses. */
export function isPublicIpAddress(address: string): boolean {
  if (typeof address !== 'string' || !address) return false;
  const ip = address.replace(/^\[|\]$/g, '');
  const v4 = parseIPv4(ip);
  if (v4) return isPublicIPv4(v4);
  if (ip.includes(':')) {
    const v6 = parseIPv6(ip);
    return v6 ? isPublicIPv6(v6) : false;
  }
  return false;
}

// ---------------------------------------------------------------------------
// URL check (static; DNS is checked at connect time)
// ---------------------------------------------------------------------------

/**
 * SSRF guard for agent pay-per-call endpoints, before any DNS lookup:
 * https only, no credentials, and either a public IP literal or a dotted
 * hostname outside local/internal suffixes.
 */
export function isSafePublicAgentEndpoint(rawUrl: string): boolean {
  if (typeof rawUrl !== 'string' || rawUrl.length > 500) return false;
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return false;
  }
  if (parsed.protocol !== 'https:') return false;
  if (parsed.username || parsed.password) return false;

  const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
  if (!host) return false;
  if (parseIPv4(host) || host.includes(':')) return isPublicIpAddress(host);
  if (!host.includes('.')) return false; // single-label names (e.g. "metadata") resolve internally
  if (host === 'localhost' || /\.(localhost|local|internal|home\.arpa|arpa)$/.test(host)) return false;
  return true;
}

// ---------------------------------------------------------------------------
// Connect-time DNS check
// ---------------------------------------------------------------------------

export class UnsafeAgentEndpointError extends Error {
  status = 400;
  constructor(message = 'This agent endpoint does not resolve to a public internet address.') {
    super(message);
  }
}

type Resolver = (
  hostname: string,
  callback: (err: NodeJS.ErrnoException | null, addresses: dns.LookupAddress[]) => void,
) => void;

const systemResolver: Resolver = (hostname, callback) =>
  dns.lookup(hostname, { all: true, verbatim: true }, callback);

/**
 * A `lookup` for http(s).request that resolves every address for the host and
 * refuses the connection if any of them is not public.
 */
export function createPublicOnlyLookup(resolve: Resolver = systemResolver) {
  return function lookup(
    hostname: string,
    options: dns.LookupOptions | number | undefined,
    callback: (...args: unknown[]) => void,
  ): void {
    const wantAll = typeof options === 'object' && options !== null && options.all === true;
    resolve(hostname, (err, addresses) => {
      if (err) return callback(err);
      const list = Array.isArray(addresses) ? addresses : [];
      if (!list.length || list.some((a) => !isPublicIpAddress(a.address))) {
        return callback(new UnsafeAgentEndpointError());
      }
      if (wantAll) return callback(null, list);
      return callback(null, list[0].address, list[0].family);
    });
  };
}

// ---------------------------------------------------------------------------
// Response shaping
// ---------------------------------------------------------------------------

export type ShapedAgentResponse = { status: number; body: string; headers: Record<string, string> };

/** Headers on every proxied reply: never renderable, never cached. */
export const AGENT_PROXY_RESPONSE_HEADERS: Record<string, string> = {
  'Content-Type': 'application/json; charset=utf-8',
  'X-Content-Type-Options': 'nosniff',
  'Content-Security-Policy': "default-src 'none'; frame-ancestors 'none'; sandbox",
  'Cache-Control': 'no-store',
};

function isJsonContentType(value: string): boolean {
  const type = value.split(';')[0].trim().toLowerCase();
  return type === 'application/json' || /^application\/[a-z0-9.+-]+\+json$/.test(type);
}

/**
 * Turns an agent's raw reply into a JSON response that is safe to serve from
 * our origin. JSON replies keep their body (re-serialized); anything else is
 * wrapped. Redirects and odd statuses become 502.
 */
export function shapeAgentResponse(upstream: { status: number; contentType: string; text: string }): ShapedAgentResponse {
  const headers = { ...AGENT_PROXY_RESPONSE_HEADERS };
  const status = Number(upstream.status);
  if (!Number.isInteger(status) || status < 200 || status > 599 || (status >= 300 && status < 400)) {
    return {
      status: 502,
      headers,
      body: JSON.stringify({ error: 'The agent endpoint returned a redirect or an invalid status. Redirects are not followed.' }),
    };
  }
  const contentType = String(upstream.contentType || '');
  if (isJsonContentType(contentType)) {
    try {
      return { status, headers, body: JSON.stringify(JSON.parse(upstream.text)) };
    } catch {
      // Declared JSON but isn't: fall through and wrap it as text.
    }
  }
  headers['X-Agent-Garden-Wrapped'] = '1';
  return {
    status,
    headers,
    body: JSON.stringify({ wrapped: true, content_type: contentType.slice(0, 200) || null, text: upstream.text }),
  };
}

// ---------------------------------------------------------------------------
// The outbound call
// ---------------------------------------------------------------------------

export const MAX_AGENT_RESPONSE_BYTES = 1_048_576;

export class AgentUpstreamError extends Error {
  status: number;
  constructor(message: string, status = 502) {
    super(message);
    this.status = status;
  }
}

/**
 * POSTs JSON to an agent endpoint with the protections above. Resolves with
 * the raw status, content type and body text (at most 1 MB).
 */
export function postJsonToAgent(
  rawUrl: string,
  body: string,
  extraHeaders: Record<string, string>,
  { timeoutMs = 15_000, lookup = createPublicOnlyLookup() } = {},
): Promise<{ status: number; contentType: string; text: string }> {
  if (!isSafePublicAgentEndpoint(rawUrl)) return Promise.reject(new UnsafeAgentEndpointError());
  const url = new URL(rawUrl);
  return new Promise((resolve, reject) => {
    const req = https.request(
      url,
      {
        method: 'POST',
        // Node's typings for `lookup` are overloaded; ours handles both forms.
        lookup: lookup as unknown as https.RequestOptions['lookup'],
        headers: {
          ...extraHeaders,
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(body),
          'User-Agent': 'AgentGarden-Invoke/2.1',
        },
        timeout: timeoutMs,
      },
      (res) => {
        const chunks: Buffer[] = [];
        let size = 0;
        res.on('data', (chunk: Buffer) => {
          size += chunk.length;
          if (size > MAX_AGENT_RESPONSE_BYTES) {
            req.destroy(new AgentUpstreamError('Upstream agent response exceeded 1MB limit.'));
            return;
          }
          chunks.push(chunk);
        });
        res.on('end', () =>
          resolve({
            status: res.statusCode || 502,
            contentType: String(res.headers['content-type'] || ''),
            text: Buffer.concat(chunks).toString('utf8'),
          }),
        );
        res.on('error', reject);
      },
    );
    req.on('timeout', () => req.destroy(new AgentUpstreamError('The agent endpoint timed out.', 504)));
    req.on('error', (err) => {
      if (err instanceof UnsafeAgentEndpointError || err instanceof AgentUpstreamError) return reject(err);
      reject(new AgentUpstreamError('Could not reach the agent endpoint.'));
    });
    req.end(body);
  });
}
