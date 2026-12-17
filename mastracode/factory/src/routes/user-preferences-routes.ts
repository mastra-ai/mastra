import type { ApiRoute } from '@mastra/core/server';
import { registerApiRoute } from '@mastra/core/server';
import type { Context } from 'hono';
import { z } from 'zod';

import { NOTIFICATION_MODES } from '../storage/domains/user-preferences/base.js';
import type { UserPreferencesStorage } from '../storage/domains/user-preferences/base.js';
import { tenantOrgId } from './provider-credentials.js';
import type { RouteAuth } from './route.js';

const preferencesUpdateSchema = z.object({ notifications: z.enum(NOTIFICATION_MODES) });

/** The signed-in user's Factory preferences; needs only auth and its storage domain. */
export function userPreferencesRoutes({
  auth,
  preferences,
}: {
  auth: RouteAuth;
  preferences: UserPreferencesStorage;
}): ApiRoute[] {
  const owner = async (c: Context): Promise<{ orgId: string; userId: string } | { response: Response }> => {
    await auth.ensureUser(c);
    const tenant = auth.tenant(c);
    if (!tenant && auth.enabled()) return { response: c.json({ error: 'unauthorized' }, 401) };
    await preferences.ensureReady();
    return tenant ? { orgId: tenantOrgId(tenant), userId: tenant.userId } : { orgId: 'local', userId: 'local' };
  };

  return [
    registerApiRoute('/web/config/preferences', {
      method: 'GET',
      requiresAuth: false,
      handler: async c => {
        const scope = await owner(c);
        if ('response' in scope) return scope.response;
        return c.json(await preferences.get(scope));
      },
    }),
    registerApiRoute('/web/config/preferences', {
      method: 'PUT',
      requiresAuth: false,
      handler: async c => {
        const scope = await owner(c);
        if ('response' in scope) return scope.response;
        const parsed = preferencesUpdateSchema.safeParse(await c.req.json().catch(() => null));
        if (!parsed.success) {
          return c.json({ error: 'invalid_preferences', message: parsed.error.issues[0]?.message }, 400);
        }
        return c.json(await preferences.set({ ...scope, notifications: parsed.data.notifications }));
      },
    }),
  ];
}
