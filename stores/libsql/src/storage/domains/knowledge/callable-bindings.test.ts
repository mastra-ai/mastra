import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { KnowledgeActionContext } from '@mastra/core/knowledge';
import { Knowledge, KnowledgeImporter, knowledgeMemoryScopes } from '@mastra/core/knowledge';
import { expect, it } from 'vitest';
import { LibSQLStore } from '../../index';

it('upgrades a stored action after restart without replacing the page', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'kb-action-'));
  const scope = 'org:acme';
  const open = async (revision: string) => {
    const storage = new LibSQLStore({ id: 'test', url: pathToFileURL(join(dir, 'pages.db')).href });
    await storage.init();
    class Source extends KnowledgeImporter({ id: 'mail', label: 'Mail' }) {
      actions = {
        reply: {
          description: 'Reply',
          revision,
          inputSchema: { type: 'object' as const, properties: {} },
          outputSchema: { type: 'string' as const },
          timeoutMs: 2000,
          execute: async () => revision,
        },
      };
      async import() {}
    }
    const kb = new Knowledge({
      storage,
      scopes: knowledgeMemoryScopes(),
      tools: true,
      importers: [new Source({ id: 'local', target: `${scope}#thread` })],
    });
    return { storage, kb, tools: kb.createTools({ principals: [scope] }) };
  };
  let app = await open('v1');
  try {
    const { page } = await app.kb.upsertPage({ scope, path: 'thread', name: 'Thread' });
    const input = { pageId: page.id, instanceId: 'local', definition: 'mail/reply', minimumRole: 'viewer' as const };
    const first = await app.kb.bindAction({ ...input, expectedVersion: page.version, revision: 'v1' });
    await app.storage.close();
    app = await open('v2');
    const call = () => app.tools.knowledge_call!.execute!({ ref: page.id, reason: 'Preview', args: {} }, {});
    expect(await call()).toMatchObject({ code: 'unavailable' });
    const updated = await app.kb.bindAction({
      ...input,
      expectedVersion: first.version,
      revision: 'v2',
      replaceBindingId: first.actionBindings![0]!.id,
    });
    await app.storage.close();
    app = await open('v2');
    expect(await app.tools.knowledge_read!.execute!({ page: page.id }, {})).toMatchObject({
      actions: [{ revision: 'v2', bindingId: updated.actionBindings![0]!.id }],
    });
    expect(await call()).toMatchObject({ status: 'success', result: 'v2' });
  } finally {
    await app.storage.close();
    await rm(dir, { recursive: true, force: true });
  }
});

it.each(['cancellation', 'lost reply', 'removed input'])(
  'replaces body links and retains the receipt after %s',
  async mode => {
    const dir = await mkdtemp(join(tmpdir(), 'kb-submit-'));
    const storage = new LibSQLStore({ id: 'submit', url: pathToFileURL(join(dir, 'pages.db')).href });
    try {
      await storage.init();
      const scope = 'org:acme';
      class Source extends KnowledgeImporter({ id: 'mail', label: 'Mail' }) {
        actions = {
          submit: {
            description: 'Submit',
            revision: '1',
            timeoutMs: 3000,
            inputSchema: { type: 'object' as const, properties: {} },
            outputSchema: { type: 'string' as const },
            execute: async ({ submission, knowledge }: KnowledgeActionContext) => {
              if (mode === 'removed input') await knowledge.read(extra.id);
              submission!.stage(target.id, target.version, '[[next]]');
              return 'private reply';
            },
          },
        };
        async import() {}
      }
      const kb = new Knowledge({
        storage,
        scopes: knowledgeMemoryScopes(),
        tools: true,
        importers: [new Source({ id: 'local', target: `${scope}#source` })],
      });
      const create = async (path: string, body = '') =>
        (await kb.upsertPage({ scope, path, name: `Page ${path}`, body })).page;
      const source = await create('source'),
        next = await create('next'),
        extra = await create('extra'),
        target = await create('target', `[[${source.id}]]`);
      await kb.bindAction({
        pageId: source.id,
        expectedVersion: source.version,
        instanceId: 'local',
        definition: 'mail/submit',
        minimumRole: 'viewer',
        revision: '1',
        writeTargetId: target.id,
      });
      const store = await kb.getStorage();
      const links = async () =>
        (await store.listPageLinks({ pageIds: [target.id], read: 'all', direction: 'out' })).map(link => link.toPageId);
      expect(await links()).toEqual([source.id]);
      const controller = new AbortController();
      const transaction = store.transaction.bind(store);
      let committed = false;
      store.transaction = async fn => {
        const result = await transaction(fn);
        if (!committed) {
          committed = true;
          if (mode === 'lost reply') throw new Error('lost reply');
          if (mode === 'removed input') await kb.removePage({ scope, path: 'extra' });
          else controller.abort();
        }
        return result;
      };
      const tools = kb.createTools({ principals: [scope] });
      const response = await tools.knowledge_call!.execute!(
        { ref: source.id, reason: 'Submit', args: {} },
        { abortSignal: controller.signal },
      );
      expect((await store.getPage({ id: target.id, read: 'all' }))?.body).toBe('[[org:acme#next]]');
      expect(await links()).toEqual([next.id]);
      expect(response).toEqual({ status: 'pending', invocationId: expect.any(String) });
      if (!response || !('invocationId' in response)) throw Error('Missing receipt key');
      await transaction(async tx => {
        expect(await tx.coordination!.read(`receipt:${response.invocationId}`)).toBeTruthy();
        expect(await tx.coordination!.read(`execution-refusal:${response.invocationId}`)).toBeNull();
      });
    } finally {
      await storage.close();
      await rm(dir, { recursive: true, force: true });
    }
  },
);
