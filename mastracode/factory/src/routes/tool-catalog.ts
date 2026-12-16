import type { FactoryCatalogTool, FactoryToolCatalog } from '@internal/factory-contract';
import { RequestContext } from '@mastra/core/request-context';
import type { ApiRoute } from '@mastra/core/server';

import { operationRoute } from '../api/http.js';
import { defineOperation, json } from '../api/operation.js';
import type { FactoryOperation } from '../api/operation.js';
import type { RouteAuth } from './route.js';

/** Where the tool catalog's entries come from. */
export interface ToolCatalogSource {
  /** Factory's own session tools this deployment offers. */
  builtins(): readonly FactoryCatalogTool[];
  /**
   * Factory integrations adding tools to sessions, in the order sessions merge them. `problem` says why
   * some of an integration's tools are missing while the rest still resolved.
   */
  integrations?: readonly {
    id: string;
    name: string;
    resolveTools(args: { requestContext: RequestContext }): Promise<{
      /** Merged first; a session stops taking them at the first name another source took. */
      agentTools: Record<string, unknown>;
      sessionTools: Record<string, unknown>;
      problem?: string;
    }>;
  }[];
  /**
   * The rest of a session's tools, resolved as a session would: the Factory `tools` option
   * (`custom`), else the project's Mastra Connect tools (`connect`).
   */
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
 * Lists every tool a Factory session gets, for the phase editor, Settings › Tools, MCP clients and the
 * CLI: Factory's own tools, then its integrations' tools, then the configured or Connect tools. A tool
 * whose name an earlier source already uses isn't listed, as sessions never get it; an integration
 * reusing a name is reported in `problem`, since sessions can't get both. When some tools can't be
 * resolved, the rest are still listed and `problem` says why.
 */
export function buildToolCatalogRoute(auth: RouteAuth, source: ToolCatalogSource): ApiRoute {
  return operationRoute(toolCatalogOperation(source), { auth });
}

function toolCatalogOperation(source: ToolCatalogSource): FactoryOperation {
  return defineOperation('toolCatalog', {
    access: 'read',
    effect: 'read',
    handle: async (_input, ctx) => {
      if (ctx.authEnabled && !ctx.tenant) return json({ error: 'unauthorized' }, 401);
      const builtins = [...source.builtins()];
      const taken = new Set(builtins.map(tool => tool.id));
      const catalog: FactoryToolCatalog = { tools: builtins };
      const problems: string[] = [];
      const requestContext = ctx.requestContext ?? new RequestContext();
      // Resolve as the caller's sessions do, under the signed-in user, never an identity the client sent.
      const tenant = ctx.authEnabled ? ctx.tenant : undefined;
      if (tenant) requestContext.set('user', { workosId: tenant.userId, organizationId: tenant.orgId });
      // Sessions merge integration tools after Factory's own, then the configured or Connect tools,
      // skipping a name an earlier source took; the catalog lists what that leaves.
      // A name set to nothing gives sessions no tool, so it isn't listed; an integration's still claims the
      // name, as sessions merge it.
      const listed = (
        resolved: Record<string, unknown>,
        entry: (id: string, tool: unknown) => FactoryCatalogTool,
        reservesUnset = false,
      ) => {
        const fresh = Object.entries(resolved).filter(([id]) => !taken.has(id));
        const tools = fresh
          .filter(([, tool]) => tool != null)
          .map(([id, tool]) => entry(id, tool))
          .sort((a, b) => a.id.localeCompare(b.id));
        for (const [id, tool] of fresh) if (tool != null || reservesUnset) taken.add(id);
        catalog.tools.push(...tools);
      };
      for (const integration of source.integrations ?? []) {
        try {
          const { agentTools, sessionTools, problem } = await integration.resolveTools({ requestContext });
          if (problem) problems.push(`Couldn't resolve some ${integration.name} tools: ${problem}`);
          // A session merges agent tools in order and drops the rest at the first name already taken. Its
          // session tools merge outside any catch: one reusing a taken name, its own agent tools' included,
          // fails every run.
          const agent = Object.entries(agentTools);
          const stop = agent.findIndex(([id]) => taken.has(id));
          const kept = stop === -1 ? agent : agent.slice(0, stop);
          const keptIds = new Set(kept.map(([id]) => id));
          const sessionClashes = Object.keys(sessionTools).filter(id => taken.has(id) || keptIds.has(id));
          const names = (ids: string[]) => ids.map(id => `\`${id}\``).join(', ');
          if (stop !== -1) {
            const lost = stop < agent.length - 1 ? ` Sessions get none of the ${integration.name} tools after it.` : '';
            problems.push(
              `${integration.name} provides ${names([agent[stop]![0]])}, which another source already provides. Factory can't give sessions both; rename or remove one.${lost}`,
            );
          }
          if (sessionClashes.length > 0) {
            problems.push(
              `${integration.name} provides ${names(sessionClashes)}, which another tool already uses. Sessions fail to run until one is renamed or removed.`,
            );
          }
          const tools = Object.fromEntries([
            ...kept,
            ...Object.entries(sessionTools).filter(([id]) => !sessionClashes.includes(id)),
          ]);
          listed(
            tools,
            (id, tool) => ({
              id,
              label: id,
              description: descriptionOf(tool),
              group: 'integration',
              integrationId: integration.id,
              integrationName: integration.name,
            }),
            true,
          );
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
      return json(catalog);
    },
  });
}
