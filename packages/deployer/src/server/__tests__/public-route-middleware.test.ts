import { Mastra } from '@mastra/core/mastra';
import { registerApiRoute } from '@mastra/core/server';
import { describe, expect, it } from 'vitest';
import { createHonoServer } from '../index';

describe('middleware on public routes', () => {
  it.each(['config', 'runtime'] as const)('runs %s middleware there only with `runOnPublicRoutes`', async source => {
    const calls: string[] = [];
    const entry = (name: string, runOnPublicRoutes?: boolean) => ({
      path: '*',
      runOnPublicRoutes,
      handler: async (_c: unknown, next: () => Promise<void>) => {
        calls.push(name);
        await next();
      },
    });
    const middleware = [entry('opted-in', true), entry('default')];

    const mastra = new Mastra({
      logger: false,
      server: {
        middleware: source === 'config' ? middleware : undefined,
        apiRoutes: [
          registerApiRoute('/public-probe', { method: 'GET', requiresAuth: false, handler: c => c.json({ ok: true }) }),
          registerApiRoute('/protected-probe', { method: 'GET', handler: c => c.json({ ok: true }) }),
        ],
      },
    });
    if (source === 'runtime') mastra.setServerMiddleware(middleware);

    const app = await createHonoServer(mastra, { tools: {} });

    for (const [path, expected] of [
      ['/public-probe', ['opted-in']],
      ['/api/auth/capabilities', ['opted-in']],
      ['/protected-probe', ['opted-in', 'default']],
    ] as const) {
      calls.length = 0;
      const response = await app.request(`http://localhost${path}`);
      expect(response.status).toBe(200);
      expect(calls).toEqual(expected);
    }
  });
});
