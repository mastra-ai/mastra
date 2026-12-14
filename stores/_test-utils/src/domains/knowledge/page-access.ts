import type { KnowledgeStorage } from '@mastra/core/storage';
import { expect, it } from 'vitest';

export function createKnowledgePageAccessTests(createStore: () => KnowledgeStorage | Promise<KnowledgeStorage>) {
  it('persists independently revocable discovery edges through reinitialization', async () => {
    const store = await createStore();
    await store.init();
    await store.dangerouslyClearAll();
    const routes = store.routes!;
    const first = { id: 'one', sourceId: 'start', targetId: 'end' };
    const second = { ...first, id: 'two', sourceId: 'alternate' };
    await routes.publish(first);
    await routes.publish(second);
    await store.init();
    expect(await routes.list()).toEqual(expect.arrayContaining([first, second]));
    await routes.remove(first.id);
    await store.init();
    expect(await routes.list()).toEqual([second]);
    await store.dangerouslyClearAll();
    expect(await routes.list()).toEqual([]);
  });
}
