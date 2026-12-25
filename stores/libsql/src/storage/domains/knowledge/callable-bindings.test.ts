import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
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
