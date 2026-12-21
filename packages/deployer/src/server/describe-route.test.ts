import { Hono } from 'hono';
import { generateSpecs, uniqueSymbol } from 'hono-openapi';
import { describe, expect, it } from 'vitest';
import { describeRoute } from './describe-route';

describe('describeRoute', () => {
  it('passes requests through to the handler', async () => {
    const app = new Hono();
    app.get('/ok', describeRoute({ description: 'ok' }), c => c.text('ok'));

    const res = await app.request('/ok');

    expect(res.status).toBe(200);
    expect(await res.text()).toBe('ok');
  });

  it('uses the same marker as hono-openapi', () => {
    const spec = { description: 'Health check endpoint', tags: ['system'] };

    const middleware = describeRoute(spec) as unknown as Record<symbol, unknown>;

    expect(middleware[uniqueSymbol]).toEqual({ spec });
  });

  it('is picked up by hono-openapi spec generation', async () => {
    const app = new Hono();
    app.get(
      '/health',
      describeRoute({ description: 'Health check endpoint', responses: { 200: { description: 'Healthy' } } }),
      c => c.text('ok'),
    );
    app.get('/hidden', describeRoute({ hide: true }), c => c.text('hidden'));

    const specs = await generateSpecs(app);

    expect(specs.paths['/health']?.get).toMatchObject({
      description: 'Health check endpoint',
      responses: { 200: { description: 'Healthy' } },
    });
    expect(specs.paths['/hidden']).toBeUndefined();
  });
});
