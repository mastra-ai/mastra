import type { MiddlewareHandler } from 'hono';
import { z } from 'zod';
import { DISCOVERY_ID } from '../integrations/intake-discovery-workflow.js';
import { INTAKE_WORKFLOW_ID } from '../integrations/intake-workflow.js';

// Runs can span organizations. Only a trusted local Studio may read them;
// neither Studio nor an authenticated user can produce an intake delivery.
export function intakeRunGuard(authenticated: boolean): MiddlewareHandler {
  return async (c, next) => {
    let path: string;
    try {
      path = decodeURIComponent(c.req.path);
    } catch {
      return c.json({ error: 'Invalid path' }, 400);
    }
    const write = !['GET', 'HEAD'].includes(c.req.method);
    const owned = z.enum([INTAKE_WORKFLOW_ID, DISCOVERY_ID]);
    if (
      (authenticated || write) &&
      (owned.safeParse(path.split('/workflows/')[1]?.split('/')[0]).success ||
        path.includes(`/schedules/schedule_${DISCOVERY_ID}-`))
    ) {
      return c.json({ error: 'Not found' }, 404);
    }
    if (write && /\/(schedules|workflows\/events)\/?$/.test(path)) {
      const body: unknown = await c.req.raw
        .clone()
        .json()
        .catch(() => undefined);
      const direct = z.object({ workflowId: owned });
      const indirect = z.object({ event: z.object({ data: direct }) });
      if (direct.safeParse(body).success || indirect.safeParse(body).success)
        return c.json({ error: 'Not found' }, 404);
    }
    return next();
  };
}
