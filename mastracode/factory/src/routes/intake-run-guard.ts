import type { MiddlewareHandler } from 'hono';
import { z } from 'zod';

// Only a trusted local Studio may inspect deployment-wide runs. An organization
// administrator isn't an administrator of the other organizations in a sweep.
export function intakeRunGuard(authenticatedHost: boolean): MiddlewareHandler {
  return async (c, next) => {
    let path: string;
    try {
      path = decodeURIComponent(c.req.path);
    } catch {
      return c.json({ error: 'Invalid path' }, 400);
    }
    const read = c.req.method === 'GET' || c.req.method === 'HEAD';
    const owned = /\/(?:workflows\/factory-intake-|schedules\/schedule_factory-intake-)/.test(path);
    if (owned && (authenticatedHost || !read)) return c.json({ error: 'Not found' }, 404);
    if (!read && /\/(?:schedules|workflows\/events)\/?$/.test(path)) {
      const reference = z.object({ workflowId: z.unknown().optional() });
      const body = reference
        .extend({ id: z.unknown().optional(), event: z.object({ data: reference }).optional().catch(undefined) })
        .safeParse(
          await c.req.raw
            .clone()
            .json()
            .catch(() => undefined),
        ).data;
      if (
        [body?.workflowId, body?.event?.data?.workflowId, body?.id].some(
          id => typeof id === 'string' && /^(?:schedule_)?factory-intake-/.test(id),
        )
      )
        return c.json({ error: 'Not found' }, 404);
    }
    return next();
  };
}
