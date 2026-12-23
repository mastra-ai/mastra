import { Hono } from 'hono';
import { describe, expect, it } from 'vitest';

import { ownerPack } from './__tests__/session-model-test-fixture.js';
import { sessionModelRoute } from './model-pack-routes.js';
import type { SessionModelTarget } from './model-pack-routes.js';
import { mountApiRoutes } from './test-utils.js';

function storeOnlyApp({ refuse = false } = {}) {
  const writes: { threadId: string; target: SessionModelTarget }[] = [];
  const app = new Hono();
  mountApiRoutes(app, [
    sessionModelRoute({
      resolveContext: async (c, address) =>
        address.threadId === 'hidden' ? { response: c.json({ error: 'not_found' }, 404) } : undefined,
      packSet: async () => ({ modelPacks: [ownerPack], defaultModelPackId: ownerPack.id }),
      write: async ({ c, address, target }) => {
        if (refuse) return { response: c.json({ error: 'refused' }, 403) };
        writes.push({ threadId: address.threadId, target });
      },
    }),
  ]);
  const put = (body: Record<string, unknown>) =>
    app.request('/web/config/session-model', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ resourceId: 'factory:fp', threadId: 't1', ...body }),
    });
  return { writes, put };
}

describe('sessionModelRoute with a host that stores the selection for the next run', () => {
  it('saves a pack selection without a live session', async () => {
    const { writes, put } = storeOnlyApp();
    const res = await put({ selection: { kind: 'pack', packId: ownerPack.id } });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ modelSelection: { kind: 'pack', packId: ownerPack.id } });
    expect(writes).toEqual([
      {
        threadId: 't1',
        target: {
          stored: { kind: 'pack', packId: ownerPack.id },
          modelId: 'anthropic/claude-opus-4-6',
          thinkingLevel: 'high',
          modelSelection: { kind: 'pack', packId: ownerPack.id },
        },
      },
    ]);
  });

  it('refuses before writing when the session is hidden, the pack is gone, or the host says no', async () => {
    const hidden = storeOnlyApp();
    expect((await hidden.put({ threadId: 'hidden', selection: { kind: 'default' } })).status).toBe(404);
    expect((await hidden.put({ selection: { kind: 'pack', packId: 'gone' } })).status).toBe(404);
    expect(hidden.writes).toEqual([]);

    const refused = storeOnlyApp({ refuse: true });
    expect((await refused.put({ selection: { kind: 'default' } })).status).toBe(403);
  });
});
