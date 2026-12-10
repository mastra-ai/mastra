import type { FactoryCatalogTool, FactoryToolCatalog } from '@internal/factory-contract';
import { RequestContext } from '@mastra/core/request-context';
import type { ApiRoute } from '@mastra/core/server';
import { registerApiRoute } from '@mastra/core/server';

import { loose } from './route.js';
import type { RouteAuth } from './route.js';

/** Where the tool catalog's entries come from. */
export interface ToolCatalogSource {
  /** Factory's own session tools this deployment offers. */
  builtins(): readonly FactoryCatalogTool[];
  /**
   * The rest of a session's tools, resolved as a session would: the Factory `tools` option
   * (`custom`), else the project's Mastra Connect tools (`connect`).
   */
  /**
   * Factory integrations adding tools to sessions, in the order sessions merge them. `problem` says why
   * some of an integration's tools are missing while the rest still resolved.
   */
  integrations?: readonly {
    id: string;
    name: string;
    resolveTools(args: {
      requestContext: RequestContext;
    }): Promise<{ tools: Record<string, unknown>; problem?: string }>;
  }[];
  extra?: {
    group: 'custom' | 'connect';
    resolveTools(args: { requestContext: RequestContext }): Promise<Record<string, unknown>> | Record<string, unknown>;
  };
}

const messageOf = (err: unknown) => (err instanceof Error ? err.message : String(err));

function descriptionOf(tool: unknown): string | null {
  const description = (tool as { description?: unknown } | undefined)?.description;
  return typeof description === 'string' && description.trim() ? description.trim() : null;
}

/**
 * Lists every tool a Factory session gets, for the phase editor and Settings › Tools: Factory's own
 * tools, then its integrations' tools, then the configured or Connect tools. A tool whose name an
 * earlier source already uses isn't listed, as sessions never get it; an integration reusing a name is
 * reported in `problem`, since sessions can't get both. When some tools can't be
 * resolved, the rest are still listed and `problem` says why.
 */
export function buildToolCatalogRoute(auth: RouteAuth, source: ToolCatalogSource): ApiRoute {
  return registerApiRoute('/web/factory/tools', {
    method: 'GET',
    requiresAuth: false,
    handler: async rawContext => {
      const c = loose(rawContext);
      if (auth.enabled()) {
        await auth.ensureUser(c);
        if (!auth.tenant(c)) return c.json({ error: 'unauthorized' }, 401);
      }
      const builtins = [...source.builtins()];
      const taken = new Set(builtins.map(tool => tool.id));
      const catalog: FactoryToolCatalog = { tools: builtins };
      const problems: string[] = [];
      const requestContext = (c.get('requestContext' as never) as RequestContext | undefined) ?? new RequestContext();
      // Sessions merge integration tools after Factory's own, then the configured or Connect tools,
      // skipping a name an earlier source took; the catalog lists what that leaves.
      const listed = (resolved: Record<string, unknown>, entry: (id: string, tool: unknown) => FactoryCatalogTool) => {
        const tools = Object.entries(resolved)
          .filter(([id]) => !taken.has(id))
          .map(([id, tool]) => entry(id, tool))
          .sort((a, b) => a.id.localeCompare(b.id));
        for (const tool of tools) taken.add(tool.id);
        catalog.tools.push(...tools);
      };
      for (const integration of source.integrations ?? []) {
        try {
          const { tools, problem } = await integration.resolveTools({ requestContext });
          if (problem) problems.push(`Couldn't resolve some ${integration.name} tools: ${problem}`);
          // Sessions can't get both tools when an integration reuses a name, so say so rather than hide it.
          const clashes = Object.keys(tools).filter(id => taken.has(id));
          if (clashes.length > 0) {
            problems.push(
              `${integration.name} provides ${clashes.map(id => `\`${id}\``).join(', ')}, which another source already provides. Factory can't give sessions both; rename or remove one.`,
            );
          }
          listed(tools, (id, tool) => ({
            id,
            label: id,
            description: descriptionOf(tool),
            group: 'integration',
            integrationId: integration.id,
            integrationName: integration.name,
          }));
        } catch (err) {
          problems.push(`Couldn't resolve the ${integration.name} tools: ${messageOf(err)}`);
        }
      }
      if (source.extra) {
        const { group, resolveTools } = source.extra;
        try {
          listed(await resolveTools({ requestContext }), (id, tool) => ({
            id,
            label: id,
            description: descriptionOf(tool),
            group,
          }));
        } catch (err) {
          problems.push(
            `Couldn't resolve the ${group === 'custom' ? 'configured' : 'Mastra Connect'} tools: ${messageOf(err)}`,
          );
        }
      }
      if (problems.length > 0) catalog.problem = problems.join(' ');
      return c.json(catalog);
    },
  });
}
