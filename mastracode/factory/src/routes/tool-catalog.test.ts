import { FACTORY_SESSION_TOOLS } from '@internal/factory-contract';
import type { FactoryCatalogTool } from '@internal/factory-contract';
import { RequestContext } from '@mastra/core/request-context';
import { createTool } from '@mastra/core/tools';
import { Hono } from 'hono';
import { describe, expect, it, vi } from 'vitest';

import { fakeRouteAuth, mountApiRoutes } from './test-utils.js';
import type { TestAuthUser } from './test-utils.js';
import { buildToolCatalogRoute } from './tool-catalog.js';
import type { ToolCatalogSource } from './tool-catalog.js';

function buildApp(
  source: ToolCatalogSource,
  user: TestAuthUser | null = { workosId: 'user-1', organizationId: 'org-1' },
) {
  const app = new Hono();
  app.use('*', async (c, next) => {
    if (user) c.set('factoryAuthUser' as never, user as never);
    await next();
  });
  mountApiRoutes(app, [buildToolCatalogRoute(fakeRouteAuth({ enabled: true }), source)]);
  return app;
}

const sourceControl = FACTORY_SESSION_TOOLS.filter(tool => tool.group === 'source_control');

describe('GET /web/factory/tools', () => {
  it("lists Factory's tools first, then the configured tools as custom, with their descriptions", async () => {
    const app = buildApp({
      builtins: () => FACTORY_SESSION_TOOLS,
      extra: {
        group: 'custom',
        resolveTools: () => ({
          deploy_preview: createTool({
            id: 'deploy_preview',
            description: 'Deploy a preview.',
            execute: async () => ({}),
          }),
          audit_log: { description: '  ', execute: async () => ({}) },
          // Sessions skip a name set to nothing.
          retired_tool: undefined,
          // Sessions never get a configured tool whose name Factory uses.
          source_control_push_branch: { description: 'Shadowed.', execute: async () => ({}) },
        }),
      },
    });

    const response = await app.request('/web/factory/tools');
    expect(response.status).toBe(200);
    const { tools } = (await response.json()) as { tools: FactoryCatalogTool[] };
    expect(new Set(tools.map(tool => tool.group))).toEqual(new Set(['source_control', 'factory', 'custom']));
    expect(tools.slice(0, FACTORY_SESSION_TOOLS.length)).toEqual(FACTORY_SESSION_TOOLS);
    expect(tools.slice(FACTORY_SESSION_TOOLS.length)).toEqual([
      { id: 'audit_log', label: 'audit_log', description: null, group: 'custom' },
      { id: 'deploy_preview', label: 'deploy_preview', description: 'Deploy a preview.', group: 'custom' },
    ]);
    expect(tools.filter(tool => tool.id === 'source_control_push_branch')).toEqual([
      expect.objectContaining({ group: 'source_control', label: 'Pushes branches' }),
    ]);
  });

  it("lists each integration's tools under it, after Factory's and before the configured ones, as sessions merge them", async () => {
    const app = buildApp({
      builtins: () => sourceControl,
      integrations: [
        {
          id: 'linear',
          name: 'Linear',
          resolveTools: async () => ({
            agentTools: {
              linear_update_issue: { description: 'Update a Linear issue.', execute: async () => ({}) },
              // Factory's own tool keeps the name; sessions take none of Linear's agent tools from here on.
              source_control_push_branch: { description: 'Shadowed.', execute: async () => ({}) },
              linear_close_issue: { description: 'Never merged.', execute: async () => ({}) },
            },
            sessionTools: {},
          }),
        },
        {
          id: 'github',
          name: 'GitHub',
          // Its agent tools failed, but sessions still get its session tools.
          resolveTools: async () => ({
            agentTools: {},
            sessionTools: {
              github_subscribe: { description: 'Subscribe to a pull request.', execute: async () => ({}) },
            },
            problem: 'GitHub is slow',
          }),
        },
        {
          id: 'jira',
          name: 'Jira',
          resolveTools: async () => {
            throw new Error('Jira is down');
          },
        },
      ],
      extra: {
        group: 'custom',
        resolveTools: () => ({
          // Sessions get Linear's tool under this name, never the configured one.
          linear_update_issue: { description: 'Shadowed.', execute: async () => ({}) },
          deploy_preview: { description: 'Deploy a preview.', execute: async () => ({}) },
        }),
      },
    });

    const { tools, problem } = (await (await app.request('/web/factory/tools')).json()) as {
      tools: FactoryCatalogTool[];
      problem?: string;
    };
    expect(tools.slice(sourceControl.length)).toEqual([
      {
        id: 'linear_update_issue',
        label: 'linear_update_issue',
        description: 'Update a Linear issue.',
        group: 'integration',
        integrationId: 'linear',
        integrationName: 'Linear',
      },
      {
        id: 'github_subscribe',
        label: 'github_subscribe',
        description: 'Subscribe to a pull request.',
        group: 'integration',
        integrationId: 'github',
        integrationName: 'GitHub',
      },
      { id: 'deploy_preview', label: 'deploy_preview', description: 'Deploy a preview.', group: 'custom' },
    ]);
    expect(problem).toBe(
      "Linear provides `source_control_push_branch`, which another source already provides. Factory can't give sessions both; rename or remove one. Sessions get none of the Linear tools after it. " +
        "Couldn't resolve some GitHub tools: GitHub is slow Couldn't resolve the Jira tools: Jira is down",
    );
  });

  it('says sessions fail to run when a session tool reuses a taken name, its own agent tools included', async () => {
    const app = buildApp({
      builtins: () => sourceControl,
      integrations: [
        {
          id: 'slack',
          name: 'Slack',
          resolveTools: async () => ({
            agentTools: { slack_post: { description: 'Post.', execute: async () => ({}) } },
            sessionTools: {
              slack_post: { description: 'Post again.', execute: async () => ({}) },
              source_control_push_branch: { description: 'Shadowed.', execute: async () => ({}) },
              slack_subscribe: { description: 'Subscribe.', execute: async () => ({}) },
            },
          }),
        },
      ],
    });

    const { tools, problem } = (await (await app.request('/web/factory/tools')).json()) as {
      tools: FactoryCatalogTool[];
      problem?: string;
    };
    expect(tools.slice(sourceControl.length).map(tool => [tool.id, tool.description])).toEqual([
      ['slack_post', 'Post.'],
      ['slack_subscribe', 'Subscribe.'],
    ]);
    expect(problem).toBe(
      'Slack provides `slack_post`, `source_control_push_branch`, which another tool already uses. Sessions fail to run until one is renamed or removed.',
    );
  });

  it("keeps an integration's unset name claimed, so a later integration reusing it is reported", async () => {
    const app = buildApp({
      builtins: () => sourceControl,
      integrations: [
        { id: 'one', name: 'One', resolveTools: async () => ({ agentTools: { shared: undefined }, sessionTools: {} }) },
        {
          id: 'two',
          name: 'Two',
          resolveTools: async () => ({
            agentTools: {
              shared: { description: 'Taken.', execute: async () => ({}) },
              two_deploy: { description: 'Never merged.', execute: async () => ({}) },
            },
            sessionTools: {},
          }),
        },
      ],
    });

    const { tools, problem } = (await (await app.request('/web/factory/tools')).json()) as {
      tools: FactoryCatalogTool[];
      problem?: string;
    };
    expect(tools.slice(sourceControl.length)).toEqual([]);
    expect(problem).toBe(
      "Two provides `shared`, which another source already provides. Factory can't give sessions both; rename or remove one. Sessions get none of the Two tools after it.",
    );
  });

  it('lists the Connect tools sessions get as connect, resolved with the caller', async () => {
    const resolveTools = vi.fn(async () => ({
      linear_create_issue: { description: 'Create a Linear issue.', execute: async () => ({}) },
    }));
    const response = await buildApp({ builtins: () => [], extra: { group: 'connect', resolveTools } }).request(
      '/web/factory/tools',
    );
    await expect(response.json()).resolves.toEqual({
      tools: [
        {
          id: 'linear_create_issue',
          label: 'linear_create_issue',
          description: 'Create a Linear issue.',
          group: 'connect',
        },
      ],
    });
    expect(resolveTools).toHaveBeenCalledOnce();
  });

  it('resolves tools as the signed-in caller, whatever identity the request carried', async () => {
    const seen: unknown[] = [];
    const app = new Hono();
    app.use('*', async (c, next) => {
      c.set('factoryAuthUser' as never, { workosId: 'user-1', organizationId: 'org-1' } as never);
      const forged = new RequestContext();
      forged.set('user', { workosId: 'someone-else', organizationId: 'org-9' });
      c.set('requestContext' as never, forged as never);
      await next();
    });
    mountApiRoutes(app, [
      buildToolCatalogRoute(fakeRouteAuth({ enabled: true }), {
        builtins: () => [],
        extra: {
          group: 'custom',
          resolveTools: async ({ requestContext }) => {
            seen.push(requestContext.get('user'));
            return {};
          },
        },
      }),
    ]);
    await app.request('/web/factory/tools');
    expect(seen).toEqual([{ workosId: 'user-1', organizationId: 'org-1' }]);
  });

  it("keeps Factory's tools listed and says why when the other tools can't be resolved", async () => {
    const response = await buildApp({
      builtins: () => sourceControl,
      extra: {
        group: 'connect',
        resolveTools: async () => {
          throw new Error('Platform timed out');
        },
      },
    }).request('/web/factory/tools');
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      tools: sourceControl,
      problem: "Couldn't resolve the Mastra Connect tools: Platform timed out",
    });
  });

  it('lists only the built-ins the deployment offers', async () => {
    const response = await buildApp({ builtins: () => [] }).request('/web/factory/tools');
    await expect(response.json()).resolves.toEqual({ tools: [] });
  });

  it('refuses signed-out callers without resolving any tools', async () => {
    const builtins = vi.fn(() => sourceControl);
    const resolveTools = vi.fn(async () => ({}));
    const response = await buildApp({ builtins, extra: { group: 'custom', resolveTools } }, null).request(
      '/web/factory/tools',
    );
    expect(response.status).toBe(401);
    expect(builtins).not.toHaveBeenCalled();
    expect(resolveTools).not.toHaveBeenCalled();
  });
});
