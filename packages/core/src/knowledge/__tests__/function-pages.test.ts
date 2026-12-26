import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { InMemoryStore } from '../../storage/mock';
import { listKnowledgeTreeChildren } from '../explorer-pages';
import type { KnowledgeActionContext } from '../index';
import { Knowledge, KnowledgeImporter } from '../index';

const scope = 'org:acme';

function setup(storage = new InMemoryStore(), revision = 'v1') {
  const calls: KnowledgeActionContext[] = [];
  class Shell extends KnowledgeImporter({ id: 'shell', label: 'Shell' }) {
    readonly actions = {
      run: {
        description: 'Run a command',
        inputSchema: z.object({ command: z.string() }),
        outputSchema: z.string(),
        revision,
        timeoutMs: 2000,
        execute: async (context: KnowledgeActionContext) => {
          calls.push(context);
          return `ran in ${context.config.folder}`;
        },
      },
    };
    async import() {}
  }
  const kb = new Knowledge({
    storage,
    scopes: {
      'org:$orgId': {
        access: [
          { principal: 'self', role: 'owner' },
          { principal: 'guest:$orgId', role: 'viewer' },
        ],
      },
      'guest:$orgId': {},
    },
    tools: true,
    importers: [new Shell({ id: 'local', target: `${scope}#web` })],
  });
  const place = (project: string, config: Record<string, unknown> = { folder: project }) =>
    kb.upsertPage({
      scope,
      path: `${project}/run`,
      name: `Run in ${project}`,
      function: { importer: 'local', name: 'run', config },
    });
  return { kb, storage, calls, place };
}

describe('function pages', () => {
  it('places one declared function twice, each with its own settings', async () => {
    const { kb, calls, place } = setup();
    const web = await place('web');
    const api = await place('api');
    expect([web.status, api.status]).toEqual(['created', 'created']);
    const { knowledge_read, knowledge_call } = kb.createTools({ principals: [scope] });
    for (const [page, folder] of [
      [web.page, 'web'],
      [api.page, 'api'],
    ] as const) {
      const read: any = await knowledge_read!.execute!({ page: page.id }, {} as never);
      expect(read.page.function).toEqual({ definition: 'shell/run' });
      expect(read.actions).toMatchObject([{ action: null, definition: 'shell/run' }]);
      expect(JSON.stringify(read)).not.toContain('"folder"');
      const result = await knowledge_call!.execute!(
        { ref: page.id, args: { command: 'test' }, reason: 'Check' },
        {} as never,
      );
      expect(JSON.stringify(result)).toContain(`ran in ${folder}`);
    }
    expect(calls).toHaveLength(2);
    const parent: any = await knowledge_read!.execute!({ page: web.page.parentId! }, {} as never);
    expect(parent.children).toMatchObject([{ id: web.page.id, function: { definition: 'shell/run' } }]);
  });

  it('writes nothing when unchanged and replaces the reference when settings or revision change', async () => {
    const { storage, place } = setup();
    const first = await place('web');
    expect(await place('web')).toMatchObject({ status: 'unchanged', page: { version: first.page.version } });
    const moved = await place('web', { folder: 'site' });
    expect(moved.status).toBe('updated');
    expect(moved.page.actionBindings).toMatchObject([{ config: { folder: 'site' } }]);
    const next = await setup(storage, 'v2').place('web', { folder: 'site' });
    expect(next.page.id).toBe(first.page.id);
    expect(next.page.actionBindings).toMatchObject([{ revision: 'v2' }]);
  });

  it('is marked for page readers without its settings, and callable only with the role', async () => {
    const { kb, calls, place } = setup();
    const { page } = await place('web', { folder: 'private-folder' });
    const store = await kb.getStorage();
    const read = { scopeIds: [page.scopeId], addresses: [scope], prefixes: [], children: [] };
    const { pages } = await listKnowledgeTreeChildren(store, { parentId: page.parentId, read });
    expect(pages).toMatchObject([{ id: page.id, function: { definition: 'shell/run' } }]);
    expect(JSON.stringify(pages)).not.toContain('private-folder');
    const { knowledge_read, knowledge_list, knowledge_call } = kb.createTools({ principals: ['guest:acme'] });
    const seen: any = await knowledge_read!.execute!({ page: page.id }, {} as never);
    expect(seen.page.function).toEqual({ definition: 'shell/run' });
    expect(seen.actions).toBeUndefined();
    const listed: any = await knowledge_list!.execute!({ from: page.parentId! }, {} as never);
    expect(JSON.stringify(listed)).toContain('"function":"shell/run"');
    const denied = await knowledge_call!.execute!(
      { ref: page.id, args: { command: 'test' }, reason: 'Check' },
      {} as never,
    ).catch((error: unknown) => String(error));
    expect(JSON.stringify(denied)).not.toContain('ran in');
    expect(calls).toHaveLength(0);
  });

  it('refuses an undeclared function before writing', async () => {
    const { kb } = setup();
    const store = await kb.getStorage();
    await expect(
      kb.upsertPage({ scope, path: 'x', name: 'X', function: { importer: 'local', name: 'nope' } }),
    ).rejects.toThrow('declares no action "nope"');
    expect(await store.getScopesByAddress([scope])).toEqual([]);
  });

  it.each(['sequence', 'named actions'])('leaves a page with %s as it was when refusing it', async kind => {
    const { kb } = setup();
    const store = await kb.getStorage();
    const { page } = await kb.upsertPage({ scope, path: 'log', name: 'Log', description: 'Kept', body: 'Original' });
    if (kind === 'sequence') await store.sequences!.markSequence({ pageId: page.id });
    else
      await kb.bindAction({
        pageId: page.id,
        expectedVersion: page.version,
        instanceId: 'local',
        definition: 'shell/run',
        revision: 'v1',
        action: 'preview',
        minimumRole: 'editor',
      });
    const before = (await store.getPage({ id: page.id, read: 'all' }))!;
    for (const expected of [undefined, { id: before.id, version: before.version }]) {
      await expect(
        kb.upsertPage({
          scope,
          path: 'log',
          name: 'Rewritten',
          description: 'Lost',
          body: 'Lost',
          ...(expected && { expected }),
          function: { importer: 'local', name: 'run' },
        }),
      ).rejects.toThrow(kind);
      const after = await store.getPage({ id: page.id, read: 'all' });
      expect(after).toMatchObject({ name: 'Log', description: 'Kept', body: 'Original', version: before.version });
      expect(after).toEqual(before);
    }
  });
});
