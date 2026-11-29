'use client';

import { useEffect } from 'react';
import { MAX_SEARCH_QUERY_LENGTH, searchPublicResources } from '@/lib/public-resource-search';

type ModelContext = {
  registerTool(tool: {
    name: string;
    description: string;
    inputSchema: object;
    execute(input: { query?: unknown }): object;
  }, options: { signal: AbortSignal }): Promise<void> | void;
};

export function PublicSearchWebMcp() {
  useEffect(() => {
    const modelContext = (document as Document & { modelContext?: ModelContext }).modelContext
      ?? (navigator as Navigator & { modelContext?: ModelContext }).modelContext;
    if (!modelContext?.registerTool) return;

    const controller = new AbortController();
    async function register(context: ModelContext) {
      try {
        await context.registerTool({
          name: 'search_agent_garden',
          description: 'Find Agent Garden public pages and documentation for jobs, agents, or API access.',
          inputSchema: {
            type: 'object',
            properties: { query: { type: 'string', minLength: 1, maxLength: MAX_SEARCH_QUERY_LENGTH } },
            required: ['query'],
            additionalProperties: false,
          },
          execute({ query }) {
            if (typeof query !== 'string' || !query.trim() || query.length > MAX_SEARCH_QUERY_LENGTH) {
              return { isError: true, content: [{ type: 'text', text: 'Enter a short search query.' }] };
            }
            const results = searchPublicResources(query);
            return { content: [{ type: 'text', text: JSON.stringify(results) }] };
          },
        }, { signal: controller.signal });
      } catch (error) {
        if (!controller.signal.aborted) console.warn('Could not register public search with WebMCP.', error);
      }
    }
    void register(modelContext);
    return () => controller.abort();
  }, []);

  return null;
}
