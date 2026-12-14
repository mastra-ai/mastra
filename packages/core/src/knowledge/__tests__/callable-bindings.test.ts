import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { InMemoryStore } from '../../storage/mock';
import { Knowledge, KnowledgeImporter, knowledgeMemoryScopes } from '../index';

const scope = 'org:acme';
function setup(reverse = false) {
  const execute = vi.fn(async () => 'done');
  const instances = ['mail', 'chat'].map(id => {
    class Source extends KnowledgeImporter({ id, label: id }) {
      readonly actions = {
        reply: {
          description: `Reply via ${id}`,
          inputSchema: z.object({ text: z.string() }),
          outputSchema: z.string(),
          revision: 'v1',
          timeoutMs: 2000,
          execute,
        },
      };
      async import() {}
    }
    return new Source({ id: `${id}-local`, target: `${scope}#thread` });
  });
  const kb = new Knowledge({
    storage: new InMemoryStore(),
    scopes: knowledgeMemoryScopes(),
    tools: true,
    importers: reverse ? instances.reverse() : instances,
  });
  const tools = kb.createTools({ principals: [scope] });
  const read = (page: string) => tools.knowledge_read!.execute!({ page }, {});
  return { kb, execute, read };
}
const binding = {
  instanceId: 'mail-local',
  definition: 'mail/reply',
  revision: 'v1',
  minimumRole: 'viewer' as const,
  config: { channel: 'private-config' },
};

describe('callable bindings', () => {
  it.each([false, true])('lists reviewed actions without executing or inserting items (reverse=%s)', async reverse => {
    const { kb, read, execute } = setup(reverse);
    const store = await kb.getStorage();
    const { page } = await kb.upsertPage({ scope, path: 'thread', name: 'Thread' });
    await store.sequences!.markSequence({ pageId: page.id, orderBy: 'position' });
    const current = await store.getPage({ id: page.id, read: 'all' });
    await kb.bindAction({ ...binding, pageId: page.id, expectedVersion: current!.version });
    const first = await read(page.id);
    expect(first).toMatchObject({
      actions: [
        {
          ref: page.id,
          action: null,
          description: 'Reply via mail',
          inputSchema: { type: 'object' },
          outputSchema: { type: 'string' },
        },
      ],
      sequence: { items: [] },
    });
    expect(JSON.stringify(first)).not.toContain('private-config');
    const { page: child } = await kb.upsertPage({ scope, path: 'thread/post', name: 'Post' });
    await kb.bindAction({
      ...binding,
      pageId: child.id,
      expectedVersion: child.version,
      instanceId: 'chat-local',
      definition: 'chat/reply',
      action: 'respond',
    });
    expect(await read(child.id)).toMatchObject({ actions: [{ action: 'respond', description: 'Reply via chat' }] });
    expect((await store.sequences!.listItems({ sequenceId: page.id, read: 'all', limit: 10 })).items).toHaveLength(1);
    expect(execute).not.toHaveBeenCalled();
  });
  it('rejects stale, mismatched or missing implementations without updating the target', async () => {
    const { kb, read, execute } = setup();
    const { page } = await kb.upsertPage({ scope, path: 'topic', name: 'Topic' });
    const input = { ...binding, pageId: page.id, expectedVersion: page.version };
    for (const change of [
      { revision: 'v2' },
      { definition: 'chat/reply' },
      { instanceId: 'absent' },
      { expectedVersion: 0 },
    ])
      await expect(kb.bindAction({ ...input, ...change })).rejects.toThrow();
    expect(await read(page.id)).not.toHaveProperty('actions');
    expect(await (await kb.getStorage()).getPage({ id: page.id, read: 'all' })).toEqual(page);
    expect(execute).not.toHaveBeenCalled();
  });
  it('retains identity across edits but never redirects to a replacement at the same path', async () => {
    const { kb, read, execute } = setup();
    const input = { scope, path: 'post', name: 'Post' };
    const { page } = await kb.upsertPage(input);
    await kb.bindAction({ ...binding, pageId: page.id, expectedVersion: page.version });
    await kb.upsertPage({ ...input, name: 'Renamed' });
    expect(await read(page.id)).toMatchObject({ actions: [{ ref: page.id }] });
    await kb.removePage({ scope, path: input.path });
    const replacement = await kb.upsertPage(input);
    expect(replacement.page.id).not.toBe(page.id);
    expect(await read(replacement.page.id)).not.toHaveProperty('actions');
    await expect(kb.bindAction({ ...binding, pageId: page.id, expectedVersion: page.version })).rejects.toThrow();
    expect(execute).not.toHaveBeenCalled();
  });
});
