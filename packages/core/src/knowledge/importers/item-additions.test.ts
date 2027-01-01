import { afterEach, describe, expect, it, vi } from 'vitest';
import { InMemoryStore } from '../../storage';
import { InMemoryKnowledgeImportersStorage } from '../../storage/domains/knowledge/importers-inmemory';
import { Knowledge, createKnowledgeImporterHost } from '../index';
import { KnowledgeImporter } from './define';
import type { KnowledgeImporterContext } from './define';
import { parseKnowledgeImporterFlushBody } from './host';
import { knowledgeImportItemProblem, knowledgeImportLinkMarker } from './sink';
import type { KnowledgeImporterOp, KnowledgeImportItem } from './types';

/** Item page keys, inline link markers and fingerprints. */

const item = (fields: Partial<KnowledgeImportItem> & { sourceId: string }): KnowledgeImportItem => ({
  title: fields.sourceId.toUpperCase(),
  body: `body of ${fields.sourceId}`,
  ...fields,
});

function setup(target = 'docs:acme#crm') {
  let ops: KnowledgeImporterOp[] = [];
  let probe: ((ctx: KnowledgeImporterContext<Record<string, never>, never>) => Promise<void>) | undefined;
  const knowledge = new Knowledge({
    storage: new InMemoryStore(),
    scopes: { 'docs:$orgId': {} },
    importers: [
      new (class extends KnowledgeImporter({ id: 'notes', label: 'Notes' }) {
        async import(ctx: KnowledgeImporterContext<Record<string, never>, never>) {
          for (const op of ops) {
            if (op.op === 'upsert') await ctx.items.upsert(op.item);
            else if (op.op === 'declare') await ctx.items.declare(op.item);
            else await ctx.items.remove(op.sourceId);
          }
          await probe?.(ctx);
        }
      })({ id: 'b1', target }),
    ],
  });
  const run = (next: KnowledgeImporterOp[], after?: typeof probe) => {
    ops = next;
    probe = after;
    return knowledge.importers!.run('b1');
  };
  const scopeId = async () => {
    const storage = await knowledge.getStorage();
    const [scope] = await storage.getScopesByAddress(['docs:acme']);
    return scope!.id;
  };
  const page = async (path: string) => {
    const storage = await knowledge.getStorage();
    return storage.getPageByPath({ scopeId: await scopeId(), path: path.split('/'), read: 'all' });
  };
  const edit = async (path: string, body: string) => {
    const storage = await knowledge.getStorage();
    const current = (await page(path))!;
    return storage.updatePage({
      id: current.id,
      expectedVersion: current.version,
      body,
      provenance: { kind: 'user', author: 'user:pat' },
    });
  };
  return { knowledge, run, page, edit };
}

describe('bodyLater declarations', () => {
  it('lists only pages declared for later text, including sequence pages', async () => {
    const { run } = setup();
    const seen: string[] = [];
    await run([], async ({ items }) => {
      await items.declare({ sourceId: 'folder', title: 'Folder' });
      await items.declare({ sourceId: 'empty', title: 'Empty', bodyLater: false });
      await items.declare({ sourceId: 'page', title: 'Page', parent: 'folder', bodyLater: true });
      await items.declare({ sourceId: 'timeline', title: 'Timeline', sequence: {}, bodyLater: true });
      seen.push(...(await items.bodies!.list()).items.map(item => item.sourceId));
    });
    expect(seen).toEqual(['page', 'timeline']);
  });

  it('keeps either declaration order waiting in one flush but never starts a wait on a saved plain page', async () => {
    const { run } = setup();
    const seen: string[] = [];
    await run([], async ({ items }) => {
      const plain = { sourceId: 'plain', title: 'Plain' };
      const waiting = { sourceId: 'waiting', title: 'Waiting', bodyLater: true };
      await items.declare(plain);
      await items.declare(waiting);
      await items.bodies!.list();
      await items.declare({ ...plain, bodyLater: true });
      await items.declare({ sourceId: 'waiting', title: 'Waiting' });
      for (const bodyLater of [false, true]) {
        const page = { sourceId: bodyLater ? 'first' : 'last', title: 'Page' };
        await items.declare({ ...page, bodyLater });
        await items.declare({ ...page, bodyLater: !bodyLater });
      }
      seen.push(...(await items.bodies!.list()).items.map(item => item.sourceId));
    });
    expect(seen).toEqual(['first', 'last', 'waiting']);
  });
});

describe('importer item keys', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('keys a parented item by its key instead of its sourceId', async () => {
    const { run, page } = setup();
    const receipt = await run([
      { op: 'upsert', item: item({ sourceId: 'hubspot:company:1', title: 'Acme', key: 'acme' }) },
      { op: 'upsert', item: item({ sourceId: 'hubspot:note:7', parent: 'hubspot:company:1', key: '7' }) },
      { op: 'upsert', item: item({ sourceId: 'hubspot:note:8', parent: 'hubspot:company:1' }) },
    ]);
    expect(receipt).toMatchObject({ outcome: 'succeeded', counts: { created: 3, refused: 0 } });
    expect((await page('crm/acme'))?.name).toBe('Acme');
    expect((await page('crm/acme/7'))?.body).toBe('body of hubspot:note:7');
    // Without a key the page keeps the escaped sourceId.
    expect((await page('crm/acme/hubspot~3Anote~3A8'))?.body).toBe('body of hubspot:note:8');
  });

  it('re-keys a page when its key changes, and rewrites the links to it', async () => {
    const { run, page } = setup();
    await run([
      { op: 'upsert', item: item({ sourceId: 'c1', key: 'old' }) },
      { op: 'upsert', item: item({ sourceId: 'c2', links: [{ sourceId: 'c1', rel: 'see' }] }) },
    ]);
    const before = (await page('crm/old'))!;
    expect((await page('crm/c2'))?.body).toBe('body of c2\n\nLinks:\n- see: [[docs:acme#crm/old]]');

    const receipt = await run([{ op: 'upsert', item: item({ sourceId: 'c1', key: 'new' }) }]);
    expect(receipt).toMatchObject({ outcome: 'succeeded', counts: { refused: 0 } });
    expect(await page('crm/old')).toBeNull();
    expect((await page('crm/new'))?.id).toBe(before.id);
    expect((await page('crm/c2'))?.body).toBe('body of c2\n\nLinks:\n- see: [[docs:acme#crm/new]]');
  });

  it('keeps the key of an existing page when the item sends none', async () => {
    const { run, page } = setup();
    await run([{ op: 'upsert', item: item({ sourceId: 'c1', key: 'acme' }) }]);
    await run([{ op: 'upsert', item: item({ sourceId: 'c1', body: 'changed' }) }]);
    expect((await page('crm/acme'))?.body).toBe('changed');
  });

  it("refuses a key another of the binding's items holds, and lands the rest", async () => {
    const { run, page } = setup();
    const receipt = await run([
      { op: 'upsert', item: item({ sourceId: 'a', key: 'same' }) },
      { op: 'upsert', item: item({ sourceId: 'b', key: 'same' }) },
      { op: 'upsert', item: item({ sourceId: 'c' }) },
    ]);
    expect(receipt).toMatchObject({ outcome: 'succeeded', counts: { created: 2, refused: 1 } });
    expect(receipt.refused).toEqual([{ sourceId: 'b', reason: 'occupied' }]);
    expect((await page('crm/same'))?.body).toBe('body of a');
  });

  it("refuses a key change onto a key another of the binding's items holds", async () => {
    const { run, page } = setup();
    await run([
      { op: 'upsert', item: item({ sourceId: 'a', key: 'taken' }) },
      { op: 'upsert', item: item({ sourceId: 'b', key: 'mine' }) },
    ]);
    const receipt = await run([{ op: 'upsert', item: item({ sourceId: 'b', key: 'taken', body: 'moved?' }) }]);
    expect(receipt.refused).toEqual([{ sourceId: 'b', reason: 'occupied' }]);
    expect((await page('crm/taken'))?.body).toBe('body of a');
    expect((await page('crm/mine'))?.body).toBe('body of b');
  });

  it('lands an upsert sent at a path and then declared at a key in the same flush, with its body', async () => {
    const { run, page } = setup();
    const receipt = await run([
      { op: 'upsert', item: item({ sourceId: 'a', path: ['docs', 'a'] }) },
      { op: 'declare', item: { sourceId: 'a', title: 'A', key: 'chosen' } },
    ]);
    expect(receipt).toMatchObject({ outcome: 'succeeded', counts: { refused: 0 } });
    expect((await page('crm/chosen'))?.body).toBe('body of a');
    expect(await page('crm/docs/a')).toBeNull();
  });

  it("takes over a person's page at the key on a first write, and refuses a key change onto one", async () => {
    const { knowledge, run, page } = setup();
    await run([{ op: 'upsert', item: item({ sourceId: 'b', key: 'mine' }) }]);
    const storage = await knowledge.getStorage();
    const crm = (await page('crm'))!;
    const who = { kind: 'user' as const, author: 'user:pat' };
    const first = await storage.createPage({
      parentId: crm.id,
      key: 'first',
      name: 'First',
      body: 'mine',
      provenance: who,
    });
    await storage.createPage({ parentId: crm.id, key: 'later', name: 'Later', body: 'mine', provenance: who });

    const receipt = await run([
      { op: 'upsert', item: item({ sourceId: 'a', key: 'first' }) },
      { op: 'upsert', item: item({ sourceId: 'b', key: 'later' }) },
    ]);
    expect(receipt.refused).toEqual([{ sourceId: 'b', reason: 'occupied' }]);
    expect(await page('crm/first')).toMatchObject({ id: first.id, body: 'body of a' });
    expect((await page('crm/later'))?.body).toBe('mine');
    expect((await page('crm/mine'))?.body).toBe('body of b');
  });

  it('refuses an item whose link rel holds a newline, so every links section line stays one line', async () => {
    const { run, page } = setup();
    const receipt = await run([
      { op: 'upsert', item: item({ sourceId: 'bob' }) },
      { op: 'upsert', item: item({ sourceId: 'deal', links: [{ sourceId: 'bob', rel: 'owned\nby' }] }) },
      { op: 'upsert', item: item({ sourceId: 'deal2', links: [{ sourceId: 'bob', rel: 'owned by' }] }) },
    ]);
    expect(receipt.refused).toEqual([{ sourceId: 'deal', reason: 'invalid' }]);
    expect(await page('crm/deal')).toBeNull();
    expect((await page('crm/deal2'))?.body).toBe('body of deal2\n\nLinks:\n- owned by: [[docs:acme#crm/bob]]');
  });

  it('holds a link whose target page was moved onto a key with a newline, then writes it once the key is fixed', async () => {
    const { knowledge, run, page } = setup();
    await run([
      { op: 'upsert', item: item({ sourceId: 'bob' }) },
      { op: 'upsert', item: item({ sourceId: 'deal', links: [{ sourceId: 'bob' }] }) },
    ]);
    const storage = await knowledge.getStorage();
    const rename = async (from: string, key: string) => {
      const bob = (await page(from))!;
      await storage.movePage({
        id: bob.id,
        expectedVersion: bob.version,
        parentId: bob.parentId!,
        key,
        provenance: { author: 'user:pat' },
      });
    };
    await rename('crm/bob', 'bo\nb');
    await run([{ op: 'upsert', item: item({ sourceId: 'deal', body: 'v2', links: [{ sourceId: 'bob' }] }) }]);
    // A line split in two would no longer read as a links section, so the link waits instead.
    expect((await page('crm/deal'))?.body).toBe('v2');
    await rename('crm/bo\nb', 'bob');
    await run([{ op: 'upsert', item: item({ sourceId: 'deal', body: 'v3', links: [{ sourceId: 'bob' }] }) }]);
    expect((await page('crm/deal'))?.body).toBe('v3\n\nLinks:\n- [[docs:acme#crm/bob]]');
  });

  it('holds a stored link whose rel has a newline instead of splitting its links section line', async () => {
    // A store written before rels were checked can still hold one.
    const proto = InMemoryKnowledgeImportersStorage.prototype;
    const saveNode = proto.saveNode;
    const writeNodes = proto.writeNodes;
    type Node = Parameters<typeof saveNode>[0];
    const stale = (node: Node): Node =>
      node.sourceId === 'deal' ? { ...node, links: node.links.map(link => ({ ...link, rel: 'owned\nby' })) } : node;
    vi.spyOn(proto, 'saveNode').mockImplementation(function (this: InMemoryKnowledgeImportersStorage, node) {
      return saveNode.call(this, stale(node));
    });
    vi.spyOn(proto, 'writeNodes').mockImplementation(function (this: InMemoryKnowledgeImportersStorage, input) {
      return writeNodes.call(this, { ...input, saves: input.saves.map(stale) });
    });
    const { run, page } = setup();
    await run([{ op: 'upsert', item: item({ sourceId: 'deal', links: [{ sourceId: 'bob', rel: 'owned by' }] }) }]);
    expect((await page('crm/deal'))?.body).toBe('body of deal');
    await run([{ op: 'upsert', item: item({ sourceId: 'bob' }) }]);
    expect((await page('crm/bob'))?.body).toBe('body of bob');
    expect((await page('crm/deal'))?.body).toBe('body of deal');
  });

  it.each([
    ['key with path', { key: 'a', path: ['a'] }, /key is not allowed with path/],
    ['an empty key', { key: '' }, /key must not be empty or blank/],
    ['a blank key', { key: '  ' }, /key must not be empty or blank/],
    ['a key too long encoded', { key: ':'.repeat(171) }, /512/],
    ['a fingerprint over 256 characters', { fingerprint: 'f'.repeat(257) }, /fingerprint must be at most 256/],
    ['a newline in a key', { key: 'a\nb' }, /key must not contain a newline/],
    ['a "|" in a key', { key: 'a|b' }, /key must not contain "\|"/],
    ['a newline in a path segment', { path: ['a\nb'] }, /path segments must not contain a newline/],
    ['a newline in the sourceId it is keyed by', { sourceId: 'a\nb' }, /sourceId must not contain a newline/],
    [
      'a newline in a link rel',
      { links: [{ sourceId: 'y', rel: 'owned\nby' }] },
      /link rel must not contain a newline/,
    ],
  ])('refuses %s', (_name, fields, problem) => {
    expect(knowledgeImportItemProblem({ sourceId: 'x', title: 'X', ...fields }, 1)).toMatch(problem);
  });

  it('accepts a key with a parent, and a 256-character fingerprint', () => {
    expect(knowledgeImportItemProblem({ sourceId: 'x', title: 'X', key: 'k', parent: 'p' }, 1)).toBeNull();
    expect(
      knowledgeImportItemProblem({ sourceId: 'x', title: 'X', body: '', fingerprint: 'f'.repeat(256) } as never, 1),
    ).toBeNull();
  });

  it('carries key and fingerprint through the flush body', () => {
    const body = { ops: [{ op: 'upsert', item: { ...item({ sourceId: 'a' }), key: 'k', fingerprint: 'v1' } }] };
    expect(parseKnowledgeImporterFlushBody(body).ops[0]).toEqual(body.ops[0]);
    expect(() =>
      parseKnowledgeImporterFlushBody({ ops: [{ op: 'declare', item: { sourceId: 'a', title: 'A', key: 3 } }] }),
    ).toThrow(TypeError);
  });

  it('refuses a new page or folder whose key from its sourceId or path holds "|", and keeps one saved before', async () => {
    const { knowledge, run, page } = setup();
    await run([{ op: 'upsert', item: item({ sourceId: 'plain' }) }]);
    const storage = await knowledge.getStorage();
    await storage.createPage({
      parentId: (await page('crm'))!.id,
      key: 'old|key',
      name: 'Old|name',
      body: '',
      provenance: { author: 'test' },
    });
    const receipt = await run([
      { op: 'upsert', item: item({ sourceId: 'plain' }) },
      { op: 'upsert', item: item({ sourceId: 'a|b' }) },
      { op: 'upsert', item: item({ sourceId: 'p', path: ['folder', 'x|y'] }) },
      { op: 'upsert', item: item({ sourceId: 'q', path: ['f|g', 'leaf'] }) },
      { op: 'upsert', item: item({ sourceId: 'old|key', title: 'Old|name' }) },
      { op: 'upsert', item: item({ sourceId: 'c', path: ['old|key', 'child'] }) },
    ]);
    expect(receipt).toMatchObject({ outcome: 'succeeded', counts: { refused: 3 } });
    expect(await page('crm/a|b')).toBeNull();
    expect(await page('crm/folder/x|y')).toBeNull();
    expect(await page('crm/f|g')).toBeNull();
    expect((await page('crm/old|key'))?.body).toBe('body of old|key');
    expect(await page('crm/old|key/child')).not.toBeNull();
  });

  it('refuses to create a target folder whose key holds "|"', async () => {
    const { run, page } = setup('docs:acme#crm|archive');
    const receipt = await run([{ op: 'upsert', item: item({ sourceId: 'a' }) }]);
    expect(receipt).toMatchObject({ outcome: 'succeeded', counts: { created: 0, refused: 1 } });
    expect(await page('crm|archive')).toBeNull();
  });

  it('refuses moving an imported page to a path whose key holds "|"', async () => {
    const { run, page } = setup();
    await run([{ op: 'upsert', item: item({ sourceId: 'r', path: ['old'] }) }]);
    const receipt = await run([{ op: 'upsert', item: item({ sourceId: 'r', path: ['a|b'] }) }]);
    expect(receipt).toMatchObject({ outcome: 'succeeded', counts: { refused: 1 } });
    expect(await page('crm/a|b')).toBeNull();
    expect(await page('crm/old')).not.toBeNull();
  });

  it('imports a title holding "|" and links to it with the "|" escaped', async () => {
    const { knowledge, run, page } = setup();
    const storage = await knowledge.getStorage();
    await run([{ op: 'upsert', item: item({ sourceId: 'plain' }) }]);
    await storage.createPage({
      parentId: (await page('crm'))!.id,
      key: 'old|key',
      name: 'Old',
      body: '',
      provenance: { author: 'test' },
    });
    const receipt = await run([
      { op: 'upsert', item: item({ sourceId: 'plan', title: 'Q3 | Q4 plan' }) },
      { op: 'upsert', item: item({ sourceId: 'plain', title: 'Plain | renamed' }) },
      { op: 'upsert', item: item({ sourceId: 'old|key' }) },
      {
        op: 'upsert',
        item: item({ sourceId: 'hub', links: [{ sourceId: 'plan', rel: 'plan' }, { sourceId: 'old|key' }] }),
      },
    ]);
    expect(receipt).toMatchObject({ outcome: 'succeeded', counts: { refused: 0 } });
    const plan = (await page('crm/plan'))!;
    expect(plan.name).toBe('Q3 | Q4 plan');
    expect((await page('crm/plain'))?.name).toBe('Plain | renamed');
    const legacy = (await page('crm/old|key'))!;
    const hub = (await page('crm/hub'))!;
    expect(hub.body).toContain('- plan: [[docs:acme#crm/plan]]');
    expect(hub.body).toContain('- [[docs:acme#crm/old\\|key]]');
    const out = async (pageId: string) =>
      (await storage.listPageLinks({ pageIds: [pageId], read: 'all', direction: 'out' }))
        .map(link => link.toPageId)
        .sort();
    expect(await out(hub.id)).toEqual([plan.id, legacy.id].sort());

    // A person's link to the imported title, with its "|" escaped, reaches it and keeps its text.
    const note = (
      await knowledge.upsertPage({ scope: 'docs:acme', path: 'note', name: 'Note', body: 'see [[Q3 \\| Q4 plan]]' })
    ).page;
    expect(await out(note.id)).toEqual([plan.id]);
    expect((await storage.getPage({ id: note.id, read: 'all' }))?.body).toBe('see [[Q3 \\| Q4 plan]]');
  });

  it('refuses keyed items on a store without page re-key', async () => {
    const { knowledge, run, page } = setup();
    const storage = await knowledge.getStorage();
    const capabilities = storage.getCapabilities();
    vi.spyOn(Object.getPrototypeOf(storage), 'getCapabilities').mockReturnValue({
      ...capabilities,
      supportsPageRekey: false,
    });
    const receipt = await run([
      { op: 'upsert', item: item({ sourceId: 'a', key: 'k' }) },
      { op: 'upsert', item: item({ sourceId: 'b' }) },
    ]);
    expect(receipt).toMatchObject({ outcome: 'succeeded', counts: { created: 1, refused: 1 } });
    expect(await page('crm/k')).toBeNull();
  });
});

describe('importer inline links', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('writes a marked link in place and leaves it out of the links section', async () => {
    const { run, page } = setup();
    await run([
      { op: 'upsert', item: item({ sourceId: 'acme', title: 'Acme' }) },
      { op: 'upsert', item: item({ sourceId: 'bob', title: 'Bob' }) },
      {
        op: 'upsert',
        item: item({
          sourceId: 'deal',
          body: `Owner: Bob ${knowledgeImportLinkMarker('bob')}\nCompany: Acme ${knowledgeImportLinkMarker('acme')}`,
          links: [
            { sourceId: 'bob', rel: 'owner' },
            { sourceId: 'acme', rel: 'company' },
            { sourceId: 'acme', rel: 'see' },
          ],
        }),
      },
    ]);
    expect((await page('crm/deal'))?.body).toBe(
      'Owner: Bob [[docs:acme#crm/bob]]\nCompany: Acme [[docs:acme#crm/acme]]',
    );
  });

  it('puts an unmarked link in the section next to marked ones', async () => {
    const { run, page } = setup();
    await run([
      { op: 'upsert', item: item({ sourceId: 'bob' }) },
      { op: 'upsert', item: item({ sourceId: 'acme' }) },
      {
        op: 'upsert',
        item: item({
          sourceId: 'deal',
          body: `Owner ${knowledgeImportLinkMarker('bob')}`,
          links: [{ sourceId: 'bob' }, { sourceId: 'acme', rel: 'company' }],
        }),
      },
    ]);
    expect((await page('crm/deal'))?.body).toBe(
      'Owner [[docs:acme#crm/bob]]\n\nLinks:\n- company: [[docs:acme#crm/acme]]',
    );
  });

  it('leaves out a marker that names no link, and one whose item has no page yet until it has one', async () => {
    const { run, page } = setup();
    await run([
      {
        op: 'upsert',
        item: item({
          sourceId: 'deal',
          body: `Owner: Bob ${knowledgeImportLinkMarker('bob')}, by ${knowledgeImportLinkMarker('nobody')}.`,
          links: [{ sourceId: 'bob' }],
        }),
      },
    ]);
    expect((await page('crm/deal'))?.body).toBe('Owner: Bob, by .');

    // A later run lands the target; settle writes the link in.
    await run([{ op: 'upsert', item: item({ sourceId: 'bob' }) }]);
    expect((await page('crm/deal'))?.body).toBe('Owner: Bob [[docs:acme#crm/bob]], by .');
  });

  it('rewrites an inline link when its target moves', async () => {
    const { run, page } = setup();
    await run([
      { op: 'upsert', item: item({ sourceId: 'folder' }) },
      { op: 'upsert', item: item({ sourceId: 'bob' }) },
      {
        op: 'upsert',
        item: item({
          sourceId: 'deal',
          body: `Owner ${knowledgeImportLinkMarker('bob')}`,
          links: [{ sourceId: 'bob' }],
        }),
      },
    ]);
    expect((await page('crm/deal'))?.body).toBe('Owner [[docs:acme#crm/bob]]');
    await run([{ op: 'upsert', item: item({ sourceId: 'bob', parent: 'folder' }) }]);
    expect((await page('crm/deal'))?.body).toBe('Owner [[docs:acme#crm/folder/bob]]');
  });

  it('writes an inline link whose rel holds a wiki-link opener as the link alone', async () => {
    const { run, page } = setup();
    await run([
      { op: 'upsert', item: item({ sourceId: 'bob' }) },
      {
        op: 'upsert',
        item: item({
          sourceId: 'deal',
          body: `Owner ${knowledgeImportLinkMarker('bob')}`,
          links: [{ sourceId: 'bob', rel: 'see [[x' }],
        }),
      },
    ]);
    expect((await page('crm/deal'))?.body).toBe('Owner [[docs:acme#crm/bob]]');
  });

  it("leaves an inline-linked body alone when the store didn't keep its template", async () => {
    const proto = InMemoryKnowledgeImportersStorage.prototype;
    const saveNode = proto.saveNode;
    const writeNodes = proto.writeNodes;
    vi.spyOn(proto, 'saveNode').mockImplementation(function (this: InMemoryKnowledgeImportersStorage, node) {
      return saveNode.call(this, { ...node, template: null });
    });
    vi.spyOn(proto, 'writeNodes').mockImplementation(function (this: InMemoryKnowledgeImportersStorage, input) {
      return writeNodes.call(this, { ...input, saves: input.saves.map(n => ({ ...n, template: null })) });
    });
    const { run, page } = setup();
    await run([
      { op: 'upsert', item: item({ sourceId: 'folder' }) },
      { op: 'upsert', item: item({ sourceId: 'bob' }) },
      {
        op: 'upsert',
        item: item({
          sourceId: 'deal',
          body: `Owner ${knowledgeImportLinkMarker('bob')}`,
          links: [{ sourceId: 'bob' }],
        }),
      },
    ]);
    expect((await page('crm/deal'))?.body).toBe('Owner [[docs:acme#crm/bob]]');
    await run([{ op: 'upsert', item: item({ sourceId: 'bob', parent: 'folder' }) }]);
    // Without the template the sink can't write the body again; it must not turn it into a links section.
    expect((await page('crm/deal'))?.body).toBe('Owner [[docs:acme#crm/bob]]');
  });

  it("leaves an inline-linked body that starts with the links heading alone when the store didn't keep its template", async () => {
    const proto = InMemoryKnowledgeImportersStorage.prototype;
    const saveNode = proto.saveNode;
    const writeNodes = proto.writeNodes;
    vi.spyOn(proto, 'saveNode').mockImplementation(function (this: InMemoryKnowledgeImportersStorage, node) {
      return saveNode.call(this, { ...node, template: null });
    });
    vi.spyOn(proto, 'writeNodes').mockImplementation(function (this: InMemoryKnowledgeImportersStorage, input) {
      return writeNodes.call(this, { ...input, saves: input.saves.map(n => ({ ...n, template: null })) });
    });
    const { run, page } = setup();
    await run([
      { op: 'upsert', item: item({ sourceId: 'folder' }) },
      { op: 'upsert', item: item({ sourceId: 'bob' }) },
      {
        op: 'upsert',
        item: item({
          sourceId: 'deal',
          body: `Links:\nOwner ${knowledgeImportLinkMarker('bob')}`,
          links: [{ sourceId: 'bob' }],
        }),
      },
    ]);
    expect((await page('crm/deal'))?.body).toBe('Links:\nOwner [[docs:acme#crm/bob]]');
    await run([{ op: 'upsert', item: item({ sourceId: 'bob', parent: 'folder' }) }]);
    expect((await page('crm/deal'))?.body).toBe('Links:\nOwner [[docs:acme#crm/bob]]');
  });

  it('leaves a page a person edited when the inline link target moves', async () => {
    const { run, page, edit } = setup();
    await run([
      { op: 'upsert', item: item({ sourceId: 'folder' }) },
      { op: 'upsert', item: item({ sourceId: 'bob' }) },
      {
        op: 'upsert',
        item: item({
          sourceId: 'deal',
          body: `Owner ${knowledgeImportLinkMarker('bob')}`,
          links: [{ sourceId: 'bob' }],
        }),
      },
    ]);
    await edit('crm/deal', 'My notes\n\nOwner [[docs:acme#crm/bob]]');
    await run([{ op: 'upsert', item: item({ sourceId: 'bob', parent: 'folder' }) }]);
    expect((await page('crm/deal'))?.body).toBe('My notes\n\nOwner [[docs:acme#crm/bob]]');
  });

  it('strips the delimiters from a sourceId inside a marker', () => {
    expect(knowledgeImportLinkMarker('a\uE001b')).toBe('\uE000ab\uE001');
  });
});

describe('importer item fingerprints', () => {
  it('reads back the fingerprint each item landed with on the next run', async () => {
    const { run } = setup();
    await run([
      { op: 'upsert', item: item({ sourceId: 'a', fingerprint: 'v1' }) },
      { op: 'upsert', item: item({ sourceId: 'b' }) },
      { op: 'declare', item: { sourceId: 'c', title: 'C' } },
    ]);
    let read: Record<string, string> | undefined;
    await run([], async ctx => {
      read = await ctx.items.fingerprints(['a', 'b', 'c', 'missing']);
    });
    expect(read).toEqual({ a: 'v1' });
  });

  it('keeps a fingerprint across a declare, and clears it on an upsert without one and on remove', async () => {
    const { run } = setup();
    await run([
      { op: 'upsert', item: item({ sourceId: 'kept', fingerprint: 'v1' }) },
      { op: 'upsert', item: item({ sourceId: 'cleared', fingerprint: 'v1' }) },
      { op: 'upsert', item: item({ sourceId: 'removed', fingerprint: 'v1' }) },
    ]);
    await run([
      { op: 'declare', item: { sourceId: 'kept', title: 'KEPT' } },
      { op: 'upsert', item: item({ sourceId: 'cleared' }) },
      { op: 'remove', sourceId: 'removed' },
    ]);
    let read: Record<string, string> | undefined;
    await run([], async ctx => {
      read = await ctx.items.fingerprints(['kept', 'cleared', 'removed']);
    });
    expect(read).toEqual({ kept: 'v1' });
  });

  it('reads no fingerprint for an item whose page a person deleted, merged away or moved to another scope, so the next upsert brings it back', async () => {
    const { knowledge, run, page } = setup();
    await run([
      { op: 'upsert', item: item({ sourceId: 'deleted', fingerprint: 'v1' }) },
      { op: 'upsert', item: item({ sourceId: 'merged', fingerprint: 'v1' }) },
      { op: 'upsert', item: item({ sourceId: 'moved', fingerprint: 'v1' }) },
      { op: 'upsert', item: item({ sourceId: 'kept', fingerprint: 'v1' }) },
    ]);
    const storage = await knowledge.getStorage();
    const who = { kind: 'user' as const, author: 'user:pat' };
    const deleted = (await page('crm/deleted'))!;
    await storage.deletePage({ id: deleted.id, expectedVersion: deleted.version, deletedBy: 'user:pat' });
    const merged = (await page('crm/merged'))!;
    const kept = (await page('crm/kept'))!;
    await storage.mergePages({
      sourceId: merged.id,
      sourceVersion: merged.version,
      targetId: kept.id,
      provenance: who,
    });
    const { scope: other } = await storage.materializeScope({
      address: 'docs:other',
      declaration: 'docs:$orgId',
      name: 'docs:other',
      provenance: who,
    });
    const moved = (await page('crm/moved'))!;
    await storage.movePage({ id: moved.id, expectedVersion: moved.version, parentId: other.id, provenance: who });

    let read: Record<string, string> | undefined;
    await run([], async ctx => {
      read = await ctx.items.fingerprints(['deleted', 'merged', 'moved', 'kept']);
    });
    expect(read).toEqual({ kept: 'v1' });

    await run([{ op: 'upsert', item: item({ sourceId: 'deleted', fingerprint: 'v1' }) }]);
    const back = await page('crm/deleted');
    expect(back).toMatchObject({ body: 'body of deleted' });
    expect(back!.id).not.toBe(deleted.id);
  });

  it('reads back an empty fingerprint and one for a sourceId named __proto__', async () => {
    const { run } = setup();
    await run([
      { op: 'upsert', item: item({ sourceId: '__proto__', fingerprint: 'v1' }) },
      { op: 'upsert', item: item({ sourceId: 'empty', fingerprint: '' }) },
    ]);
    let landed: Record<string, string> | undefined;
    await run([], async ctx => {
      landed = await ctx.items.fingerprints(['__proto__', 'empty']);
    });
    let sent: Record<string, string> | undefined;
    await run(
      [
        { op: 'upsert', item: item({ sourceId: '__proto__', fingerprint: 'v2' }) },
        { op: 'upsert', item: item({ sourceId: 'empty', fingerprint: '' }) },
      ],
      async ctx => {
        sent = await ctx.items.fingerprints(['__proto__', 'empty']);
      },
    );
    for (const read of [landed!, sent!]) {
      expect(Object.hasOwn(read, '__proto__')).toBe(true);
      expect(read.empty).toBe('');
    }
    expect(landed!['__proto__']).toBe('v1');
    expect(sent!['__proto__']).toBe('v2');
  });

  it("reads this run's own upserts and removes before they land", async () => {
    const { run } = setup();
    await run([{ op: 'upsert', item: item({ sourceId: 'gone', fingerprint: 'v1' }) }]);
    let read: Record<string, string> | undefined;
    await run(
      [
        { op: 'upsert', item: item({ sourceId: 'new', fingerprint: 'v2' }) },
        { op: 'remove', sourceId: 'gone' },
      ],
      async ctx => {
        read = await ctx.items.fingerprints(['new', 'gone']);
      },
    );
    expect(read).toEqual({ new: 'v2' });
  });

  it('reads nothing from a host without readFingerprints', async () => {
    const { knowledge, run } = setup();
    await run([{ op: 'upsert', item: item({ sourceId: 'a', fingerprint: 'v1' }) }]);
    const host = createKnowledgeImporterHost(knowledge, {
      bindings: [{ id: 'b1', importer: 'notes', target: 'docs:acme#crm', settings: {}, credentials: {} }],
    });
    const { readFingerprints: _dropped, ...withoutRead } = host;
    let read: Record<string, string> | undefined;
    const { runKnowledgeImport } = await import('./runner');
    await runKnowledgeImport({
      importers: [
        new (class extends KnowledgeImporter({ id: 'notes', label: 'Notes' }) {
          async import(ctx: KnowledgeImporterContext<Record<string, never>, never>) {
            read = await ctx.items.fingerprints(['a']);
          }
        })({ id: 'b1', target: 'docs:acme#crm' }),
      ],
      host: withoutRead,
      bindingId: 'b1',
    });
    expect(read).toEqual({});
  });

  it('refuses more than 500 sourceIds in one host read', async () => {
    const { knowledge } = setup();
    const host = createKnowledgeImporterHost(knowledge, {
      bindings: [{ id: 'b1', importer: 'notes', target: 'docs:acme#crm', settings: {}, credentials: {} }],
    });
    const started = await host.startRun('b1');
    if (started.status !== 'started') throw new Error('not started');
    const sourceIds = Array.from({ length: 501 }, (_, i) => `s${i}`);
    await expect(
      host.readFingerprints!({ runId: started.runId, generation: started.generation, sourceIds }),
    ).rejects.toMatchObject({ status: 400 });
  });
});
