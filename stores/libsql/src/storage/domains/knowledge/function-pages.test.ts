import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { KnowledgeActionContext } from '@mastra/core/knowledge';
import { Knowledge, KnowledgeImporter } from '@mastra/core/knowledge';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LibSQLStore } from '../../index';

const scope = 'org:acme';
const secret = 'private-folder-7f3a';
let dir: string;
let app: Awaited<ReturnType<typeof open>>;

async function open(options: { revision?: string; declared?: boolean; guests?: boolean } = {}) {
  const { revision = 'v1', declared = true, guests = true } = options;
  const storage = new LibSQLStore({ id: 'test', url: pathToFileURL(join(dir, 'pages.db')).href });
  await storage.init();
  const calls: KnowledgeActionContext[] = [];
  const action = {
    description: 'Run a command',
    revision,
    inputSchema: { type: 'object' as const, properties: {} },
    outputSchema: { type: 'string' as const },
    timeoutMs: 2000,
    execute: async (context: KnowledgeActionContext) => {
      calls.push(context);
      return 'ran';
    },
  };
  class Shell extends KnowledgeImporter({ id: 'shell', label: 'Shell' }) {
    readonly actions = { [declared ? 'run' : 'other']: action };
    async import() {}
  }
  const kb = new Knowledge({
    storage,
    scopes: {
      'org:$orgId': {
        access: [
          { principal: 'self', role: 'owner' },
          ...(guests ? [{ principal: 'guest:$orgId', role: 'viewer' as const }] : []),
        ],
      },
      'guest:$orgId': {},
    },
    tools: true,
    importers: [new Shell({ id: 'local', target: `${scope}#work` })],
  });
  const tools = (principal: string) => kb.createTools({ principals: [principal] });
  const call = (principal: string, ref: string) =>
    Promise.resolve(tools(principal).knowledge_call!.execute!({ ref, reason: 'Check', args: {} }, {} as never)).catch(
      (error: unknown) => ({ error: String(error) }),
    );
  return { storage, kb, calls, tools, call };
}

const place = (config: Record<string, unknown> = { folder: secret }, extra = {}) =>
  app.kb.upsertPage({
    scope,
    path: 'work/run',
    name: 'Run',
    function: { importer: 'local', name: 'run', config, ...extra },
  });

async function reopen(options?: Parameters<typeof open>[0]) {
  await app.storage.close();
  app = await open(options);
}

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'kb-function-'));
  app = await open();
});
afterEach(async () => {
  vi.restoreAllMocks();
  await app.storage.close();
  await rm(dir, { recursive: true, force: true });
});

describe('function pages on disk', () => {
  it('keeps the page, its settings and its reference across a restart', async () => {
    const { page } = await place();
    await reopen();
    expect(await place()).toMatchObject({ status: 'unchanged', page: { id: page.id, version: page.version } });
    expect(await app.call(scope, page.id)).toMatchObject({ status: 'success', result: 'ran' });
    expect(app.calls).toMatchObject([{ config: { folder: secret } }]);
  });

  it('stops running when the declaration changes or goes away, until it is placed again', async () => {
    const { page } = await place();
    await reopen({ declared: false });
    expect(await app.call(scope, page.id)).toMatchObject({ code: 'unavailable' });
    await reopen({ revision: 'v2' });
    expect(await app.call(scope, page.id)).toMatchObject({ code: 'unavailable' });
    expect(app.calls).toHaveLength(0);
    expect(await place()).toMatchObject({ status: 'updated', page: { id: page.id } });
    expect(await app.call(scope, page.id)).toMatchObject({ status: 'success' });
  });

  it('finishes a page whose write was interrupted before the reference', async () => {
    const store = await app.kb.getStorage();
    vi.spyOn(store, 'updatePage').mockRejectedValue(new Error('interrupted'));
    await expect(place()).rejects.toThrow('interrupted');
    vi.restoreAllMocks();
    await reopen();
    const again = await place();
    expect(again.page.actionBindings).toHaveLength(1);
    expect(await app.call(scope, again.page.id)).toMatchObject({ status: 'success' });
  });

  it.each([
    ['settings', [{ at: new Date() }, {}]],
    ['a role', [{}, { minimumRole: 'admin' }]],
  ] as const)('writes nothing for invalid %s', async (_, [config, extra]) => {
    await expect(place(config as never, extra)).rejects.toThrow('Invalid');
    expect(await (await app.kb.getStorage()).getScopesByAddress([scope])).toEqual([]);
  });

  it('hides the settings from readers and refuses anyone without the role or with access removed', async () => {
    const { page } = await place();
    const reader = app.tools('guest:acme');
    const seen = [
      await reader.knowledge_read!.execute!({ page: page.id }, {} as never),
      await reader.knowledge_list!.execute!({ from: page.parentId! }, {} as never),
      await reader.knowledge_search!.execute!({ query: secret }, {} as never),
      await app.tools(scope).knowledge_read!.execute!({ page: page.id }, {} as never),
      await app.tools(scope).knowledge_activity!.execute!({ since: '2020-01-01' }, {} as never),
    ];
    expect(seen[0]).toMatchObject({ page: { function: { definition: 'shell/run' } } });
    // The search result repeats the query itself, so only its hits count.
    seen[2] = (seen[2] as { results?: unknown }).results ?? null;
    expect(JSON.stringify(seen)).not.toContain(secret);
    expect(await app.call('guest:acme', page.id)).not.toMatchObject({ status: 'success' });
    await reopen({ guests: false });
    expect(JSON.stringify(await app.call('guest:acme', page.id))).not.toContain('shell/run');
    expect(app.calls).toHaveLength(0);
  });
});
