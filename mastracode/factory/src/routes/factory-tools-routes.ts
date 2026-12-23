import type { ApiRoute } from '@mastra/core/server';
import { registerApiRoute } from '@mastra/core/server';
import type { Context } from 'hono';
import { z } from 'zod';

import type { FactoryProject, UpdateFactoryProjectInput } from '../storage/domains/projects/base.js';
import { UUID_PATTERN } from './contracts.js';
import type { RouteAuth } from './route.js';

const UUID_RE = new RegExp(UUID_PATTERN);

const toolsUpdateSchema = z.object({ connectConnectionIds: z.array(z.string().min(1)).max(100) });

export interface FactoryToolsProjects {
  ensureReady(): Promise<void>;
  get(args: { orgId: string; id: string }): Promise<FactoryProject | null>;
  update(args: { orgId: string; id: string; input: UpdateFactoryProjectInput }): Promise<FactoryProject | null>;
}

/**
 * A Factory project's saved Connect connection selection:
 * `GET`/`PUT /web/factory/projects/:id/tools`. Admins change them; members read them.
 */
export function factoryToolsRoutes({
  auth,
  projects,
}: {
  auth: RouteAuth;
  projects: FactoryToolsProjects;
}): ApiRoute[] {
  const resolve = async (
    c: Context,
  ): Promise<{ orgId: string; id: string; project: FactoryProject } | { response: Response }> => {
    await auth.ensureUser(c);
    const tenant = auth.tenant(c);
    if (!tenant?.orgId) return { response: c.json({ error: 'unauthorized' }, 401) };
    await projects.ensureReady();
    const id = c.req.param('id');
    const project = id && UUID_RE.test(id) ? await projects.get({ orgId: tenant.orgId, id }) : null;
    if (!id || !project) return { response: c.json({ error: 'Project not found' }, 404) };
    return { orgId: tenant.orgId, id, project };
  };

  return [
    registerApiRoute('/web/factory/projects/:id/tools', {
      method: 'GET',
      requiresAuth: false,
      handler: async c => {
        const scope = await resolve(c);
        if ('response' in scope) return scope.response;
        return c.json({ connectConnectionIds: scope.project.connectConnectionIds });
      },
    }),
    registerApiRoute('/web/factory/projects/:id/tools', {
      method: 'PUT',
      requiresAuth: false,
      handler: async c => {
        const scope = await resolve(c);
        if ('response' in scope) return scope.response;
        if (!(await auth.isOrganizationAdmin(c, scope.orgId))) return c.json({ error: 'forbidden' }, 403);
        const parsed = toolsUpdateSchema.safeParse(await c.req.json().catch(() => null));
        if (!parsed.success) {
          return c.json({ error: 'invalid_tools', message: parsed.error.issues[0]?.message }, 400);
        }
        const connectConnectionIds = [...new Set(parsed.data.connectConnectionIds)];
        const project = await projects.update({ orgId: scope.orgId, id: scope.id, input: { connectConnectionIds } });
        if (!project) return c.json({ error: 'Project not found' }, 404);
        return c.json({ connectConnectionIds: project.connectConnectionIds });
      },
    }),
  ];
}
