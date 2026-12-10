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
  extra?: {
    group: 'custom' | 'connect';
    resolveTools(args: { requestContext: RequestContext }): Promise<Record<string, unknown>> | Record<string, unknown>;
  };
}

function descriptionOf(tool: unknown): string | null {
  const description = (tool as { description?: unknown } | undefined)?.description;
  return typeof description === 'string' && description.trim() ? description.trim() : null;
}

/**
 * Lists every tool a Factory session gets, for the phase editor and Settings › Tools: Factory's own
 * tools, then the configured or Connect tools. A configured tool whose name Factory already uses
 * isn't listed, as sessions never get it. When those tools can't be resolved, the built-ins are
 * still listed and `problem` says why.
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
      if (source.extra) {
        const { group, resolveTools } = source.extra;
        const requestContext = (c.get('requestContext' as never) as RequestContext | undefined) ?? new RequestContext();
        try {
          const resolved = await resolveTools({ requestContext });
          const extra = Object.entries(resolved)
            .filter(([id]) => !taken.has(id))
            .map(([id, tool]): FactoryCatalogTool => ({ id, label: id, description: descriptionOf(tool), group }))
            .sort((a, b) => a.id.localeCompare(b.id));
          catalog.tools.push(...extra);
        } catch (err) {
          catalog.problem = `Couldn't resolve the ${group === 'custom' ? 'configured' : 'Mastra Connect'} tools: ${
            err instanceof Error ? err.message : String(err)
          }`;
        }
      }
      return c.json(catalog);
    },
  });
}
