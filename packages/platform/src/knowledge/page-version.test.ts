import { Knowledge } from '@mastra/core/knowledge';
import { InMemoryStore } from '@mastra/core/storage';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PlatformKnowledge, encodeKnowledgeTransport } from './index';

const principals = ['team:docs'];
const scopes = { 'team:$teamId': { access: [{ principal: 'self' as const, role: 'editor' as const }] } };

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

/** What the model is told about the tool's input. */
const described = (tool: { inputSchema?: any }) =>
  JSON.stringify(tool.inputSchema['~standard'].jsonSchema.input({ target: 'draft-07' }));

/** A hosted instance backed by a real in-memory store, with the setting it sends. */
async function hosted(setting: { requireExpectedVersion?: unknown }, failedLoads = 0) {
  const local = new Knowledge({ storage: new InMemoryStore(), scopes, tools: true });
  const store = await local.getStorage();
  const { page } = await local.upsertPage({ scope: 'team:docs', path: 'guide', name: 'Guide', body: 'first' });
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    const operation = url.split('/').at(-1)!;
    if (operation === 'getScopeDeclarations' && failedLoads-- > 0)
      return Response.json({ detail: 'Try again' }, { status: 503 });
    if (operation === 'getScopeDeclarations')
      return new Response(encodeKnowledgeTransport({ result: scopes, ...setting }));
    const { input } = JSON.parse(String(init.body));
    const result = await Reflect.apply(Reflect.get(store, operation), store, [input]);
    return new Response(encodeKnowledgeTransport({ result }));
  });
  const knowledge = new PlatformKnowledge({
    instanceId: 'kn_1',
    accessToken: 'test',
    apiUrl: 'http://localhost',
    tools: true,
  });
  const pageTool = (options?: { requireExpectedVersion?: boolean }) =>
    knowledge.createTools({ principals, ...options }).knowledge_page!;
  const edit = async (args: Record<string, unknown> = {}, options?: { requireExpectedVersion?: boolean }) => {
    try {
      return await pageTool(options).execute!(
        { op: 'write', page: 'team:docs#guide', body: 'edited', ...args },
        {} as never,
      );
    } catch (error) {
      return { error: true, message: String(error) };
    }
  };
  const body = async () => (await store.getPage({ id: page.id, read: 'all' }))?.body;
  return { knowledge, pageTool, edit, body, page };
}

describe('the version an agent names to edit a page', () => {
  it('is needed from the first call when the instance asks for it', async () => {
    const { edit, body, page } = await hosted({ requireExpectedVersion: true });
    expect(await edit()).toMatchObject({
      error: true,
      message: expect.stringContaining('KNOWLEDGE_EXPECTED_VERSION_REQUIRED'),
    });
    expect(await body()).toBe('first');
    expect(await edit({ expectedVersion: page.version })).not.toMatchObject({ error: true });
    expect(await body()).toBe('edited');
  });

  it('fails the call when the setting cannot load, instead of editing without the check', async () => {
    const { edit, body } = await hosted({ requireExpectedVersion: true }, 1);
    expect(await edit()).toMatchObject({ error: true, message: expect.stringContaining('Try again') });
    expect(await body()).toBe('first');
    expect(await edit()).toMatchObject({
      error: true,
      message: expect.stringContaining('KNOWLEDGE_EXPECTED_VERSION_REQUIRED'),
    });
    expect(await body()).toBe('first');
  });

  it('is needed even when the app says it is not', async () => {
    const { edit, body } = await hosted({ requireExpectedVersion: true });
    expect(await edit({}, { requireExpectedVersion: false })).toMatchObject({ error: true });
    expect(await body()).toBe('first');
  });

  it.each([{ requireExpectedVersion: false }, {}, { requireExpectedVersion: 'yes' }])(
    'is optional when the instance sends %j, unless the app asks for it',
    async setting => {
      const { edit, body } = await hosted(setting);
      expect(await edit({}, { requireExpectedVersion: true })).toMatchObject({ error: true });
      expect(await body()).toBe('first');
      expect(await edit()).not.toMatchObject({ error: true });
      expect(await body()).toBe('edited');
    },
  );

  it('creates a page without one', async () => {
    const { knowledge } = await hosted({ requireExpectedVersion: true });
    const created = await knowledge.createTools({ principals }).knowledge_page!.execute!(
      { op: 'write', scope: 'team:docs', name: 'New', body: 'new' },
      {} as never,
    );
    expect(created).not.toMatchObject({ error: true });
  });

  it('is described as required until the instance says otherwise', async () => {
    const required = 'Required to edit, move, merge or delete a page';
    const on = await hosted({ requireExpectedVersion: true });
    expect(described(on.pageTool())).toContain(required);
    const off = await hosted({ requireExpectedVersion: false });
    await off.knowledge.resolveScopeDeclarations();
    expect(described(off.pageTool())).not.toContain(required);
    const app = new PlatformKnowledge({ instanceId: 'kn_1', appToken: 'mkt_test', tools: true });
    expect(described(app.createTools().knowledge_page!)).toContain(required);
  });
});
