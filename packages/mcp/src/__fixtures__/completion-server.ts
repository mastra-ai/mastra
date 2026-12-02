import { MCPServer } from '../server/server';

const LANGUAGES = ['go', 'javascript', 'python', 'pytorch', 'pyside', 'rust', 'typescript'];
const FRAMEWORKS: Record<string, string[]> = {
  python: ['django', 'fastapi', 'flask'],
  typescript: ['express', 'fastify', 'hono'],
};
const REPOS: Record<string, string[]> = {
  'mastra-ai': ['mastra', 'mastra-docs'],
  modelcontextprotocol: ['modelcontextprotocol', 'typescript-sdk'],
};

const TAGS = Array.from({ length: 40 }, (_, i) => `tag-${i}`);

const startingWith = (values: string[], prefix: string) => values.filter(value => value.startsWith(prefix));

/**
 * An MCPServer whose prompts and resource template both autocomplete, shared by the HTTP
 * and stdio completion tests. `completeDelayMs` slows every completion down.
 */
export function createCompletionServer({ completeDelayMs = 0 }: { completeDelayMs?: number } = {}): MCPServer {
  return new MCPServer({
    name: 'Completion Server',
    version: '1.0.0',
    // Serves 2025-11-25 clients over HTTP too.
    legacy: 'stateless',
    tools: {},
    prompts: {
      listPrompts: async () => [
        {
          name: 'code_review',
          arguments: [{ name: 'language', required: true }, { name: 'framework' }],
        },
        {
          name: 'catalog',
          arguments: [{ name: 'item' }, { name: 'tag' }, { name: 'broken' }, { name: 'malformed' }],
        },
      ],
      getPromptMessages: async ({ name }) => [{ role: 'user', content: { type: 'text', text: `Run ${name}` } }],
      complete: async ({ name, argument, context }) => {
        if (completeDelayMs) await new Promise(resolve => setTimeout(resolve, completeDelayMs));
        if (name === 'code_review' && argument.name === 'language') {
          return { values: startingWith(LANGUAGES, argument.value) };
        }
        if (name === 'code_review' && argument.name === 'framework') {
          const options = FRAMEWORKS[context?.arguments?.language ?? ''] ?? [];
          return { values: startingWith(options, argument.value) };
        }
        if (argument.name === 'item') {
          // More matches than one response may carry.
          return { values: Array.from({ length: 250 }, (_, i) => `item-${i}`) };
        }
        if (argument.name === 'tag') {
          // Pages its own matches and reports how many exist, without setting hasMore.
          const matches = startingWith(TAGS, argument.value);
          return { values: matches.slice(0, 5), total: matches.length };
        }
        if (argument.name === 'broken') throw new Error('catalog database unavailable');
        return { values: [1, 2, 3] } as unknown as { values: string[] };
      },
    },
    resources: {
      listResources: async () => [{ uri: 'repo://readme', name: 'readme' }],
      getResourceContent: async () => ({ text: 'readme' }),
      resourceTemplates: async () => [{ uriTemplate: 'repo://{owner}/{repo}', name: 'repository' }],
      complete: async ({ uri, argument, context }) => {
        if (completeDelayMs) await new Promise(resolve => setTimeout(resolve, completeDelayMs));
        // Callbacks are keyed by template, even when the client sent a concrete URI.
        if (uri !== 'repo://{owner}/{repo}') throw new Error(`unexpected uri ${uri}`);
        if (argument.name === 'owner') return { values: startingWith(Object.keys(REPOS), argument.value) };
        const repos = REPOS[context?.arguments?.owner ?? ''] ?? [];
        const values = startingWith(repos, argument.value);
        return { values, total: values.length, hasMore: false };
      },
    },
  });
}
