import { registerApiRoute } from '@mastra/core/server';
import type { Context } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { z } from 'zod';

import { getFactoryAuthUser } from '../auth.js';
import { PLATFORM_AUTH_PROVIDER } from '../platform-auth-host.js';
import { FACTORY_WEB_PAGES } from '../telemetry-types.js';
import { captureFactoryWebActivity, isFactoryTelemetryOptedIn } from '../telemetry.js';
import type { FactoryTelemetry } from '../telemetry.js';
import { Route } from './route.js';
import type { RouteDependencies } from './route.js';

const activitySchema = z
  .object({
    activity: z.enum(['page_view', 'interaction']),
    page: z.enum(FACTORY_WEB_PAGES),
  })
  .strict();

// Core bundles Hono declarations, so the same runtime Context has distinct
// nominal request types across the package boundary (as in other route modules).
function localContext(context: unknown): Context {
  return context as Context;
}

interface TelemetryRoutesDeps extends RouteDependencies {
  providerName?: string;
  onAnonymousActivity: FactoryTelemetry['anonymousWebActivity'];
  publicOrigin: string;
  allowedOrigins: string[];
}

export class TelemetryRoutes extends Route<TelemetryRoutesDeps> {
  private readonly budgets = new Map<string, { until: number; count: number }>();

  routes() {
    const limitBody = bodyLimit({ maxSize: 512 });
    const origins = new Set([this.deps.publicOrigin, ...this.deps.allowedOrigins]);
    return [
      registerApiRoute('/web/telemetry/activity', {
        method: 'POST',
        middleware: (context, next) => limitBody(localContext(context), next),
        handler: async context => {
          const c = localContext(context);
          const authEnabled = this.deps.auth.enabled();
          if (authEnabled) await this.deps.auth.ensureUser(c);
          const actor = authEnabled ? this.deps.auth.tenant(c) : undefined;
          if (authEnabled && !actor?.userId) return c.body(null, 401);
          const origin = c.req.header('Origin');
          if (origin ? !origins.has(origin) : !authEnabled) return c.body(null, 403);
          if (c.req.header('Content-Type')?.split(';')[0]?.trim().toLowerCase() !== 'application/json') {
            return c.body(null, 415);
          }
          const parsed = activitySchema.safeParse(await c.req.json().catch(() => undefined));
          if (!parsed.success) return c.body(null, 400);
          if (!isFactoryTelemetryOptedIn()) return c.body(null, 204);

          // Bound capture rate and memory per process; this is not a distributed
          // quota or a promise of exactly-once delivery.
          const key = actor ? JSON.stringify([actor.orgId, actor.userId]) : 'installation';
          const now = Date.now();
          const previous = this.budgets.get(key);
          if (previous && previous.until > now) {
            if (previous.count >= 60) return c.body(null, 204);
            previous.count += 1;
          } else {
            if (this.budgets.size >= 10_000) {
              for (const [id, budget] of this.budgets) {
                if (budget.until <= now) this.budgets.delete(id);
              }
              if (this.budgets.size >= 10_000) return c.body(null, 204);
            }
            this.budgets.set(key, { until: now + 60_000, count: 1 });
          }
          if (
            actor &&
            this.deps.providerName === PLATFORM_AUTH_PROVIDER &&
            getFactoryAuthUser(c)?.apiKeyPermissions === undefined
          ) {
            captureFactoryWebActivity(parsed.data, actor);
          } else {
            this.deps.onAnonymousActivity(parsed.data);
          }
          return c.body(null, 204);
        },
      }),
    ];
  }
}
