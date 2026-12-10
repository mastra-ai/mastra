import { describe, expect, it } from 'vitest';
import { setRunAgentScopes } from '../../agent/scopes';
import { RequestContext } from '../../request-context';
import { InMemoryStore } from '../../storage';
import { MastraVector } from '../../vector';
import type { MastraEmbeddingModel, QueryResult } from '../../vector';
import { knowledgeMemoryScopes } from '../declarations';
import { Knowledge } from '../index';
import type { KnowledgeChangeEvent } from '../index';

/** Records which ids are embedded; enough of a vector store for writes. */
class RecordingVector extends MastraVector {
  rows = new Map<string, string>();
  indexes = new Set<string>();
  constructor() {
    super({ id: 'recording' });
  }
  async upsert({ ids, metadata }: any): Promise<string[]> {
    ids.forEach((id: string, i: number) => this.rows.set(id, metadata?.[i]?.kind ?? ''));
    return ids;
  }
  async deleteVectors({ ids }: any): Promise<void> {
    for (const id of ids ?? []) this.rows.delete(id);
  }
  async createIndex({ indexName }: any): Promise<void> {
    this.indexes.add(indexName);
  }
  async listIndexes(): Promise<string[]> {
    return [...this.indexes];
  }
  async query(): Promise<QueryResult[]> {
    return [];
  }
  async describeIndex(): Promise<any> {
    return { dimension: 2, count: this.rows.size, metric: 'cosine' };
  }
  async deleteIndex(): Promise<void> {}
  async updateVector(): Promise<void> {}
  async deleteVector(): Promise<void> {}
}

const embedder = {
  specificationVersion: 'v2',
  provider: 'test',
  modelId: 'flat',
  maxEmbeddingsPerCall: 1,
  supportsParallelCalls: true,
  doEmbed: async ({ values }: { values: string[] }) => ({ embeddings: values.map(() => [1, 0]) }),
} as unknown as MastraEmbeddingModel<string>;

const memory = knowledgeMemoryScopes();

function setup() {
  const storage = new InMemoryStore();
  const vector = new RecordingVector();
  const knowledge = new Knowledge({
    storage,
    tools: true,
    vector,
    embedder,
    scopes: {
      ...memory,
      'org:$orgId': memory['org:$orgId'],
      'docs:$orgId': {
        belongsTo: 'org:$orgId',
        access: [{ principal: 'org:$orgId', role: 'viewer' }],
        pages: [{ key: 'start', name: 'Start here' }],
      },
    },
  });
  const tools = knowledge.createTools();
  const call = (held: string[], tool: string, input: Record<string, unknown>) => {
    const requestContext = new RequestContext();
    setRunAgentScopes(requestContext, held);
    return tools[tool]!.execute!(input as never, { requestContext, agent: { agentId: 'a' } } as never) as Promise<any>;
  };
  return { knowledge, storage, vector, call };
}

describe('Knowledge host page writes', () => {
  it('creates a page at a key path, then updates it in place and skips unchanged writes', async () => {
    const { knowledge, vector } = setup();
    const events: KnowledgeChangeEvent[] = [];
    knowledge.onChange(event => events.push(event));

    const first = await knowledge.upsertPage({
      scope: 'docs:acme',
      path: 'guides/install',
      name: 'Install',
      description: 'How to install',
      body: 'npm i acme',
      author: 'sync:docs',
    });
    expect(first.status).toBe('created');
    expect(first.page).toMatchObject({ key: 'install', name: 'Install', body: 'npm i acme', version: 1 });
    expect(first.page.createdBy.author).toBe('sync:docs');

    const again = await knowledge.upsertPage({
      scope: 'docs:acme',
      path: 'guides/install',
      name: 'Install',
      description: 'How to install',
      body: 'npm i acme',
    });
    expect(again).toMatchObject({ status: 'unchanged', page: { id: first.page.id, version: 1 } });

    const updated = await knowledge.upsertPage({
      scope: 'docs:acme',
      path: 'guides/install',
      name: 'Install',
      body: 'pnpm add acme',
    });
    expect(updated).toMatchObject({
      status: 'updated',
      page: { id: first.page.id, version: 2, body: 'pnpm add acme' },
    });
    expect(updated.page.description).toBe('How to install');

    expect(vector.rows.get(`page:${first.page.id}`)).toBe('page');
    expect(events.filter(event => event.kind === 'page').map(event => (event as { op: string }).op)).toEqual([
      'create',
      'create',
      'update',
    ]);
  });

  it('creates missing pages along the path named by their key, and later writes name them', async () => {
    const { knowledge, storage, vector } = setup();
    const { page } = await knowledge.upsertPage({ scope: 'docs:acme', path: 'guides/cli/login', name: 'Log in' });
    const store = (await storage.getStore('knowledge'))!;
    const guides = await store.getPageByPath({ scopeId: page.scopeId, path: ['guides'], read: 'all' });
    expect(guides).toMatchObject({ name: 'guides', key: 'guides' });
    const cli = await store.getPageByPath({ scopeId: page.scopeId, path: ['guides', 'cli'], read: 'all' });
    expect([guides!.id, cli!.id, page.id].map(id => vector.rows.has(`page:${id}`))).toEqual([true, true, true]);

    const named = await knowledge.upsertPage({
      scope: 'docs:acme',
      path: 'guides',
      name: 'Guides',
      body: 'All guides',
    });
    expect(named).toMatchObject({ status: 'updated', page: { id: guides!.id, name: 'Guides' } });
  });

  it('keeps notes on a page across body updates', async () => {
    const { knowledge } = setup();
    const { page } = await knowledge.upsertPage({ scope: 'docs:acme', path: 'faq', name: 'FAQ', body: 'v1' });
    const store = await knowledge.getStorage();
    await store.addNote({
      pageId: page.id,
      text: 'Customers keep asking about SSO.',
      stampScopeIds: [page.scopeId],
      mentions: [],
      provenance: { author: 'agent:support' },
    });
    await knowledge.upsertPage({ scope: 'docs:acme', path: 'faq', name: 'FAQ', body: 'v2' });
    const { notes } = await store.listNotes({ pageId: page.id, read: 'all' });
    expect(notes.map(note => note.text)).toEqual(['Customers keep asking about SSO.']);
  });

  it('is readable by runs the scope rules let in, not by others', async () => {
    const { knowledge, call } = setup();
    await knowledge.upsertPage({ scope: 'docs:acme', path: 'install', name: 'Install', body: 'npm i acme' });
    const read = await call(['org:acme'], 'knowledge_read', { page: 'docs:acme#install' });
    expect(read.page.name).toBe('Install');
    await expect(call(['org:other'], 'knowledge_read', { page: 'docs:acme#install' })).rejects.toThrow(/not found/);
  });

  it('removes a page and its vector, and returns null when there is nothing to remove', async () => {
    const { knowledge, vector, call } = setup();
    const { page } = await knowledge.upsertPage({ scope: 'docs:acme', path: 'old', name: 'Old', body: 'gone soon' });
    const removed = await knowledge.removePage({ scope: 'docs:acme', path: 'old' });
    expect(removed).toMatchObject({ id: page.id });
    expect(removed!.deletedAt).toBeInstanceOf(Date);
    expect(vector.rows.has(`page:${page.id}`)).toBe(false);
    await expect(call(['org:acme'], 'knowledge_read', { page: 'docs:acme#old' })).rejects.toThrow(/not found/);

    expect(await knowledge.removePage({ scope: 'docs:acme', path: 'old' })).toBeNull();
    expect(await knowledge.removePage({ scope: 'docs:nobody', path: 'old' })).toBeNull();

    const recreated = await knowledge.upsertPage({ scope: 'docs:acme', path: 'old', name: 'Old', body: 'back' });
    expect(recreated.status).toBe('created');
    expect(recreated.page.id).not.toBe(page.id);
  });

  it('writes a page declared in config but refuses to remove it, and refuses a page with children', async () => {
    const { knowledge } = setup();
    const start = await knowledge.upsertPage({ scope: 'docs:acme', path: 'start', name: 'Start here', body: 'Hi' });
    expect(start.status).toBe('updated');
    await expect(knowledge.removePage({ scope: 'docs:acme', path: 'start' })).rejects.toThrow(
      `"docs:acme#start" is declared in config; change the scope's pages to remove it.`,
    );

    await knowledge.upsertPage({ scope: 'docs:acme', path: 'guides/install', name: 'Install' });
    await expect(knowledge.removePage({ scope: 'docs:acme', path: 'guides' })).rejects.toThrow(
      '"docs:acme#guides" has child pages: 2 pages with it. To delete them all, pass withChildren: true and expectedPages: 2.',
    );
  });

  it('refuses undeclared scopes and bad paths', async () => {
    const { knowledge } = setup();
    await expect(knowledge.upsertPage({ scope: 'wiki:acme', path: 'a', name: 'A' })).rejects.toThrow(
      /does not match a declared scope type/,
    );
    for (const path of ['', '/', '//']) {
      await expect(knowledge.upsertPage({ scope: 'docs:acme', path, name: 'A' })).rejects.toThrow(/at least one key/);
    }
    await expect(knowledge.upsertPage({ scope: 'docs:acme', path: 'a#b', name: 'A' })).rejects.toThrow();
  });

  it('treats leading, trailing and doubled slashes as the clean path everywhere a path is parsed', async () => {
    const { knowledge, call } = setup();
    const docs = ['org:acme'];
    const first = await knowledge.upsertPage({ scope: 'docs:acme', path: 'models/gateways/', name: 'Gateways' });
    expect(first.status).toBe('created');
    expect(first.page.key).toBe('gateways');
    for (const path of ['models/gateways', '/models/gateways', 'models//gateways/']) {
      const again = await knowledge.upsertPage({ scope: 'docs:acme', path, name: 'Gateways' });
      expect(again).toMatchObject({ status: 'unchanged', page: { id: first.page.id } });
    }
    for (const page of ['docs:acme#models/gateways/', 'docs:acme#models//gateways', 'docs:acme#/models/gateways']) {
      expect((await call(docs, 'knowledge_read', { page })).page.id).toBe(first.page.id);
    }
    const note = await knowledge.addNote({
      scope: 'docs:acme',
      path: 'models/gateways/',
      text: 'See [[docs:acme#models/gateways/]].',
    });
    expect(note.mentions).toEqual([first.page.id]);
    await expect(knowledge.removePage({ scope: 'docs:acme', path: 'models/gateways/' })).resolves.toMatchObject({
      id: first.page.id,
    });
  });

  it('settles concurrent writes to one new path on a single page', async () => {
    const { knowledge } = setup();
    const results = await Promise.all(
      ['one', 'two', 'three'].map(body =>
        knowledge.upsertPage({ scope: 'docs:acme', path: 'race', name: 'Race', body }),
      ),
    );
    expect(new Set(results.map(result => result.page.id)).size).toBe(1);
  });

  describe('expected', () => {
    const faq = { scope: 'docs:acme', path: 'guides/faq', name: 'FAQ' };

    it('updates the page it read, at the version it read, and indexes and links it', async () => {
      const { knowledge, storage, vector } = setup();
      const { page } = await knowledge.upsertPage({ ...faq, body: 'placeholder' });
      vector.rows.delete(`page:${page.id}`);

      const filled = await knowledge.upsertPage({
        ...faq,
        body: 'See [[docs:acme#start]]',
        expected: { id: page.id, version: page.version },
      });
      expect(filled).toMatchObject({
        status: 'updated',
        page: { id: page.id, version: 2, body: 'See [[docs:acme#start]]' },
      });
      expect(vector.rows.get(`page:${page.id}`)).toBe('page');
      const store = (await storage.getStore('knowledge'))!;
      const links = await store.listPageLinks({ pageIds: [page.id], read: 'all', direction: 'out' });
      expect(links).toHaveLength(1);
    });

    it('refuses when someone wrote the page since, even with the same content, and keeps their edit', async () => {
      const { knowledge } = setup();
      const { page } = await knowledge.upsertPage({ ...faq, body: 'placeholder' });
      await knowledge.upsertPage({ ...faq, body: 'Agent notes', author: 'agent:a' });

      for (const body of ['imported', 'Agent notes']) {
        await expect(
          knowledge.upsertPage({ ...faq, body, expected: { id: page.id, version: page.version } }),
        ).rejects.toMatchObject({ name: 'KnowledgeConflictError' });
      }
      expect(await knowledge.upsertPage({ ...faq, body: 'Agent notes' })).toMatchObject({
        status: 'unchanged',
        page: { version: 2 },
      });
    });

    it('refuses a different page that replaced it at the same path and version', async () => {
      const { knowledge } = setup();
      const { page } = await knowledge.upsertPage({ ...faq, body: 'placeholder' });
      await knowledge.removePage(faq);
      const replacement = await knowledge.upsertPage({ ...faq, body: 'Replacement' });
      expect(replacement.page).toMatchObject({ version: 1 });
      expect(replacement.page.id).not.toBe(page.id);

      await expect(
        knowledge.upsertPage({ ...faq, body: 'imported', expected: { id: page.id, version: 1 } }),
      ).rejects.toMatchObject({ name: 'KnowledgeConflictError' });
      expect((await knowledge.upsertPage({ ...faq, body: 'Replacement' })).status).toBe('unchanged');
    });

    it('creates nothing for a page that is gone: not the page, its parents or its scope', async () => {
      const { knowledge, storage } = setup();
      const { page } = await knowledge.upsertPage({ ...faq, body: 'one' });
      await knowledge.removePage(faq);
      await knowledge.removePage({ scope: 'docs:acme', path: 'guides' });
      const expected = { id: page.id, version: page.version };

      await expect(knowledge.upsertPage({ ...faq, body: 'two', expected })).rejects.toMatchObject({
        name: 'KnowledgeConflictError',
      });
      expect(await knowledge.removePage({ scope: 'docs:acme', path: 'guides' })).toBeNull();
      await expect(
        knowledge.upsertPage({ scope: 'docs:globex', path: 'faq', name: 'FAQ', body: 'x', expected }),
      ).rejects.toMatchObject({ name: 'KnowledgeConflictError' });
      const store = (await storage.getStore('knowledge'))!;
      expect(await store.getScopesByAddress(['docs:globex'])).toEqual([]);
    });

    it('refuses when the page is edited or removed between its read and its write', async () => {
      const { knowledge, storage } = setup();
      const store = (await storage.getStore('knowledge'))!;
      const update = store.updatePage.bind(store);
      for (const [race, after] of [
        [
          (id: string) => update({ id, expectedVersion: 1, body: 'Agent notes', provenance: { author: 'agent:a' } }),
          { body: 'Agent notes', deleted: false },
        ],
        [
          (id: string) => store.deletePage({ id, expectedVersion: 1, deletedBy: 'agent:a' }),
          { body: 'placeholder', deleted: true },
        ],
      ] as const) {
        const { page } = await knowledge.upsertPage({ ...faq, body: 'placeholder' });
        store.updatePage = async input => {
          store.updatePage = update;
          await race(page.id);
          return update(input);
        };
        await expect(
          knowledge.upsertPage({ ...faq, body: 'imported', expected: { id: page.id, version: 1 } }),
        ).rejects.toMatchObject({ name: 'KnowledgeConflictError' });
        const stored = await store.getPage({ id: page.id, read: 'all' });
        expect({ body: stored?.body, deleted: Boolean(stored?.deletedAt) }).toEqual(after);
        await knowledge.removePage(faq);
      }
    });
  });

  describe('notes', () => {
    it('adds a note runs can read, embeds it and links [[scope#path]] mentions', async () => {
      const { knowledge, vector, call } = setup();
      const install = await knowledge.upsertPage({ scope: 'docs:acme', path: 'install', name: 'Install' });
      await knowledge.upsertPage({ scope: 'docs:acme', path: 'sso', name: 'SSO' });
      const note = await knowledge.addNote({
        scope: 'docs:acme',
        path: 'install',
        text: 'Needs [[docs:acme#sso]] set up first; see [[Nowhere]].',
        when: new Date('2026-11-01'),
      });
      expect(note.pageId).toBe(install.page.id);
      expect(note.provenance.author).toBe('host');
      expect(note.mentions).toHaveLength(1);
      expect(vector.rows.has(`note:${note.id}`)).toBe(true);

      const read = await call(['org:acme'], 'knowledge_read', { page: 'docs:acme#install' });
      expect(read.notes.map((n: { text: string }) => n.text)).toEqual([note.text]);
      await expect(knowledge.addNote({ scope: 'docs:acme', path: 'missing', text: 'x' })).rejects.toThrow(/not found/);
    });

    it('stamps a note so only readers of those scopes see it', async () => {
      const { knowledge, call } = setup();
      await knowledge.upsertPage({ scope: 'docs:acme', path: 'install', name: 'Install' });
      await knowledge.addNote({ scope: 'docs:acme', path: 'install', text: 'Acme only', stamps: ['org:acme'] });
      const read = await call(['org:acme'], 'knowledge_read', { page: 'docs:acme#install' });
      expect(read.notes.map((n: { text: string }) => n.text)).toEqual(['Acme only']);
    });

    it('updates a note as a new note and drops the old one and its vector', async () => {
      const { knowledge, vector, storage, call } = setup();
      await knowledge.upsertPage({ scope: 'docs:acme', path: 'install', name: 'Install' });
      const old = await knowledge.addNote({
        scope: 'docs:acme',
        path: 'install',
        text: 'Node 18',
        when: new Date('2026-10-01'),
      });
      const updated = await knowledge.updateNote({ id: old.id, text: 'Node 20' });
      expect(updated.id).not.toBe(old.id);
      expect(updated.when).toEqual(old.when);
      expect(updated.stampScopeIds).toEqual(old.stampScopeIds);
      expect(vector.rows.has(`note:${old.id}`)).toBe(false);
      expect(vector.rows.has(`note:${updated.id}`)).toBe(true);
      const read = await call(['org:acme'], 'knowledge_read', { page: 'docs:acme#install' });
      expect(read.notes.map((n: { text: string }) => n.text)).toEqual(['Node 20']);

      const store = await knowledge.getStorage();
      await expect(knowledge.updateNote({ id: updated.id, text: 'word '.repeat(400) })).rejects.toThrow(/250 token/);
      expect((await store.getNote({ id: updated.id, read: 'all' }))?.text).toBe('Node 20');
      await expect(knowledge.updateNote({ id: old.id, text: 'gone' })).rejects.toThrow(/not found/);
    });

    it('removes a note and its vector, and returns null when it is already gone', async () => {
      const { knowledge, vector, call } = setup();
      await knowledge.upsertPage({ scope: 'docs:acme', path: 'install', name: 'Install' });
      const note = await knowledge.addNote({ scope: 'docs:acme', path: 'install', text: 'Old tip' });
      expect((await knowledge.removeNote({ id: note.id }))?.deletedBy).toBe('host');
      expect(vector.rows.has(`note:${note.id}`)).toBe(false);
      const read = await call(['org:acme'], 'knowledge_read', { page: 'docs:acme#install' });
      expect(read.notes).toEqual([]);
      expect(await knowledge.removeNote({ id: note.id })).toBeNull();
      expect(await knowledge.removeNote({ id: 'nope' })).toBeNull();
    });

    it('leaves one note when two updates of the same note race', async () => {
      const { knowledge, call } = setup();
      await knowledge.upsertPage({ scope: 'docs:acme', path: 'install', name: 'Install' });
      const old = await knowledge.addNote({ scope: 'docs:acme', path: 'install', text: 'Node 18' });
      const results = await Promise.allSettled([
        knowledge.updateNote({ id: old.id, text: 'Node 20' }),
        knowledge.updateNote({ id: old.id, text: 'Node 22' }),
      ]);
      expect(results.map(result => result.status).sort()).toEqual(['fulfilled', 'rejected']);
      const winner = results.find(result => result.status === 'fulfilled') as PromiseFulfilledResult<{ text: string }>;
      const read = await call(['org:acme'], 'knowledge_read', { page: 'docs:acme#install' });
      expect(read.notes.map((n: { text: string }) => n.text)).toEqual([winner.value.text]);
    });
  });
});
