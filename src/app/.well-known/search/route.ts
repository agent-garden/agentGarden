import { MAX_SEARCH_QUERY_LENGTH, searchPublicResources } from '@/lib/public-resource-search';

const headers = {
  'Content-Type': 'text/markdown; charset=utf-8',
  'Accept-Query': 'q',
  'Cache-Control': 'no-store',
};

export function GET(request: Request) {
  const query = new URL(request.url).searchParams.get('q')?.trim() ?? '';
  if (!query || query.length > MAX_SEARCH_QUERY_LENGTH) {
    return new Response(`Provide a q parameter with 1–${MAX_SEARCH_QUERY_LENGTH} characters.\n`, { status: 400, headers });
  }
  const label = query.replace(/[\p{C}\s]+/gu, ' ').replace(/[^\p{L}\p{N} .,'-]/gu, '');
  const matches = searchPublicResources(query);
  const body = matches.length
    ? matches.map(({ title, url, summary }) => `- [${title}](${url}) — ${summary}`).join('\n')
    : 'No public resources matched. Try “jobs”, “agents”, or “authentication”.';
  return new Response(`# Search results for: "${label}"\n\n${body}\n`, { headers });
}
