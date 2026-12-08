import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { A2A_VERSION } from '@/lib/agent-discovery';
import { MAX_SEARCH_QUERY_LENGTH, searchPublicResources } from '@/lib/public-resource-search';

const MAX_BODY_BYTES = 8192;
const RequestEnvelope = z.object({
  jsonrpc: z.literal('2.0'),
  id: z.union([z.string(), z.number(), z.null()]).optional(),
  method: z.string(),
  params: z.unknown().optional(),
});
const SearchMessage = z.object({
  message: z.object({
    messageId: z.string().min(1).max(128),
    role: z.literal('ROLE_USER'),
    parts: z.array(z.object({
      text: z.string(),
      mediaType: z.literal('text/plain').optional(),
      metadata: z.record(z.string(), z.unknown()).optional(),
    }).strict()).min(1).max(4),
  }),
});

function rpcError(id: string | number | null, code: number, message: string) {
  return Response.json({ jsonrpc: '2.0', id, error: { code, message } });
}

export async function POST(request: Request) {
  if (request.headers.get('content-type')?.split(';')[0].trim().toLowerCase() !== 'application/json') {
    return new Response(null, { status: 415 });
  }

  const reader = request.body?.getReader();
  if (!reader) return rpcError(null, -32700, 'Invalid JSON payload');
  const decoder = new TextDecoder();
  let body = '';
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_BODY_BYTES) {
        await reader.cancel();
        return new Response(null, { status: 413 });
      }
      body += decoder.decode(value, { stream: true });
    }
    body += decoder.decode();
  } finally {
    reader.releaseLock();
  }

  let raw: unknown;
  try {
    raw = JSON.parse(body);
  } catch {
    return rpcError(null, -32700, 'Invalid JSON payload');
  }

  const envelope = RequestEnvelope.safeParse(raw);
  if (!envelope.success) return rpcError(null, -32600, 'Invalid Request');
  const { id, method, params } = envelope.data;
  if (id === undefined) return new Response(null, { status: 204 });
  const version = request.headers.get('A2A-Version')
    ?? new URL(request.url).searchParams.get('A2A-Version');
  if ((version?.trim() || '0.3') !== A2A_VERSION) {
    return rpcError(id, -32009, `Send A2A-Version: ${A2A_VERSION}.`);
  }
  if (method !== 'SendMessage') return rpcError(id, -32601, 'Method not found');

  const input = SearchMessage.safeParse(params);
  const query = input.success ? input.data.message.parts.map(part => part.text).join(' ').trim() : '';
  if (!query || query.length > MAX_SEARCH_QUERY_LENGTH) {
    return rpcError(id, -32602, `Send a ROLE_USER message with 1–${MAX_SEARCH_QUERY_LENGTH} characters of text.`);
  }

  const results = searchPublicResources(query);
  const text = results.length
    ? results.map(result => `${result.title}: ${result.summary} ${result.url}`).join('\n')
    : 'No public resources matched. Try asking about jobs, the agent directory, or authentication.';
  return Response.json({
    jsonrpc: '2.0',
    id,
    result: { message: { messageId: randomUUID(), role: 'ROLE_AGENT', parts: [{ text }] } },
  });
}
