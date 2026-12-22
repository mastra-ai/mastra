import { describe, expect, it, vi } from 'vitest';
import { setRunAgentScopes } from '../../agent/scopes';
import { RequestContext } from '../../request-context';
import { InMemoryStore } from '../../storage';
import { knowledgeMemoryScopes } from '../declarations';
import { Knowledge } from '../index';

function caller(knowledge: Knowledge, scopes: string[]) {
  const tools = knowledge.createTools();
  const requestContext = new RequestContext();
  setRunAgentScopes(requestContext, scopes);
  const context = { requestContext, agent: { agentId: 'a', resourceId: 'u-1', threadId: 't-1' } };
  const call = (tool: string, input: Record<string, unknown>) =>
    tools[tool]!.execute!(input as never, context as never) as Promise<any>;
  const page = (input: Record<string, unknown>) => call('knowledge_page', { op: 'write', scope: 'org:acme', ...input });
  return { call, page };
}

function setup() {
  const knowledge = new Knowledge({ storage: new InMemoryStore(), scopes: knowledgeMemoryScopes(), tools: true });
  return { ...caller(knowledge, ['org:acme']), other: caller(knowledge, ['org:other']) };
}

describe('knowledge_page create with a path in name', () => {
  async function pages(storage: InMemoryStore) {
    const store = (await storage.getStore('knowledge'))!;
    const [scope] = await store.getScopesByAddress(['org:acme']);
    const all: { name: string; key?: string; parentId: string | null }[] = [];
    const walk = async (parentId: string) => {
      for (const child of (await store.listChildPages({ parentId, read: 'all' })).pages) {
        all.push({ name: child.name, key: child.key, parentId: child.parentId });
        await walk(child.id);
      }
    };
    if (scope) await walk(scope.id);
    return all;
  }
  function withStore() {
    const storage = new InMemoryStore();
    const knowledge = new Knowledge({ storage, scopes: knowledgeMemoryScopes(), tools: true });
    return { storage, ...caller(knowledge, ['org:acme']) };
  }

  it('creates missing parents at the scope root and titles the page with the last segment', async () => {
    const { page, call, storage } = withStore();
    const created = await page({ name: 'a/b/c', body: 'leaf' });
    expect(created.page.name).toBe('c');
    expect(created.page.ref).toBe('org:acme#a/b/c');
    expect(created.warning).toBeUndefined();
    const read = await call('knowledge_read', { page: 'org:acme#a/b' });
    expect(JSON.stringify(read)).toContain('"name":"b"');
    expect((await pages(storage)).map(p => p.name)).toEqual(['a', 'b', 'c']);
  });

  it('reuses parents that already exist', async () => {
    const { page, storage } = withStore();
    const a = await page({ name: 'Area A', key: 'a' });
    const created = await page({ name: 'a/b/c' });
    expect(created.page.ref).toBe('org:acme#a/b/c');
    const all = await pages(storage);
    expect(all.map(p => p.name)).toEqual(['Area A', 'b', 'c']);
    expect(all.find(p => p.name === 'b')!.parentId).toBe(a.page.id);
    const again = await page({ name: 'a/b/d' });
    expect(again.page.ref).toBe('org:acme#a/b/d');
    expect((await pages(storage)).map(p => p.name)).toEqual(['Area A', 'b', 'c', 'd']);
  });

  it('names the empty parents it created, and none when every parent existed', async () => {
    const { page, storage } = withStore();
    const created = await page({ name: 'source/a/b' });
    const all = await pages(storage);
    expect(created.createdParents).toEqual([
      { id: expect.any(String), name: 'source', ref: 'org:acme#source' },
      { id: expect.any(String), name: 'a', ref: 'org:acme#source/a' },
    ]);
    expect(created.createdParents.map((p: { name: string }) => p.name)).toEqual(
      all.filter(p => p.name !== 'b').map(p => p.name),
    );
    const again = await page({ name: 'source/a/c' });
    expect(again.createdParents).toBeUndefined();
    const flat = await page({ name: 'Flat', key: 'flat' });
    expect(flat.createdParents).toBeUndefined();
  });

  it('reads the path relative to parent, and keys only the new page with an explicit key', async () => {
    const { page } = withStore();
    const runbooks = await page({ name: 'Runbooks', key: 'runbooks' });
    const nested = await page({ name: 'deploy/Rollback steps', key: 'rollback', parent: runbooks.page.ref });
    expect(nested.page.name).toBe('Rollback steps');
    expect(nested.page.ref).toBe('org:acme#runbooks/deploy/rollback');
  });

  it('trims each segment, so the returned ref reads back and links', async () => {
    const { page, call, storage } = withStore();
    const created = await page({ name: ' CI / CD ' });
    expect(created.page.name).toBe('CD');
    expect(created.page.ref).toBe('org:acme#CI/CD');
    expect((await pages(storage)).map(p => [p.name, p.key])).toEqual([
      ['CI', 'CI'],
      ['CD', 'CD'],
    ]);
    const read = await call('knowledge_read', { page: created.page.ref });
    expect(JSON.stringify(read)).toContain('"name":"CD"');
    const linking = await page({ name: 'Linker', key: 'linker', body: `See [[${created.page.ref}]].` });
    expect(linking.unresolvedLinks).toBeUndefined();
    expect(linking.uncheckedLinks).toBeUndefined();
  });

  it('reuses an existing parent for a padded segment', async () => {
    const { page, storage } = withStore();
    const ci = await page({ name: 'CI', key: 'CI' });
    const created = await page({ name: 'CI / Deploy' });
    expect(created.page.ref).toBe('org:acme#CI/Deploy');
    const all = await pages(storage);
    expect(all.map(p => p.name)).toEqual(['CI', 'Deploy']);
    expect(all.find(p => p.name === 'Deploy')!.parentId).toBe(ci.page.id);
  });

  it.each(['a/ /b', 'a/   '])('refuses the whitespace-only segment in %j, writing nothing', async name => {
    const { page, storage } = withStore();
    await expect(page({ name })).rejects.toThrow('empty or blank');
    expect(await pages(storage)).toEqual([]);
  });

  it.each([
    ['a derived parent key', { name: `${'p'.repeat(256)}/q` }],
    ['a derived leaf key', { name: `p/${'q'.repeat(256)}` }],
    ['an explicit leaf key', { name: 'p/q', key: 'k'.repeat(256) }],
    ['an encoded key', { name: `${'#'.repeat(86)}/q` }],
  ])('refuses %s over 255 characters before writing any parent, without transactions', async (_, input) => {
    const { page, storage } = withStore();
    const store = (await storage.getStore('knowledge'))!;
    vi.spyOn(store, 'knowledgeLimits', 'get').mockReturnValue(undefined);
    const capabilities = store.getCapabilities();
    vi.spyOn(store, 'getCapabilities').mockReturnValue({ ...capabilities, supportsTransactions: false });
    await expect(page(input)).rejects.toThrow('at most 255 characters');
    expect(await pages(storage)).toEqual([]);
  });

  it('accepts keys of exactly 255 characters', async () => {
    const { page } = withStore();
    const created = await page({ name: `${'p'.repeat(255)}/q`, key: 'k'.repeat(200) });
    expect(created.page.ref).toBe(`org:acme#${'p'.repeat(255)}/${'k'.repeat(200)}`);
  });

  // "org:acme#" is 9 units and each "/" is 1, so 255 + 247 lands the ref on 512.
  it.each([
    ['derived keys', { name: `${'a'.repeat(255)}/${'b'.repeat(248)}` }],
    ['an explicit leaf key', { name: `${'a'.repeat(255)}/b`, key: 'k'.repeat(248) }],
    ['astral titles counted in UTF-16 units', { name: `${'😀'.repeat(128)}/${'b'.repeat(247)}` }],
  ])('refuses %s whose returned ref is over 512 before writing any parent', async (_, input) => {
    const { page, storage } = withStore();
    const store = (await storage.getStore('knowledge'))!;
    vi.spyOn(store, 'knowledgeLimits', 'get').mockReturnValue(undefined);
    const capabilities = store.getCapabilities();
    vi.spyOn(store, 'getCapabilities').mockReturnValue({ ...capabilities, supportsTransactions: false });
    await expect(page(input)).rejects.toThrow('over the 512 a [[link]] can reach');
    expect(await pages(storage)).toEqual([]);
  });

  it("counts the anchor parent's key path in the returned ref", async () => {
    const { page, storage } = withStore();
    const parent = await page({ name: 'Runbooks', key: 'runbooks' });
    vi.spyOn((await storage.getStore('knowledge'))!, 'knowledgeLimits', 'get').mockReturnValue(undefined);
    // "org:acme#runbooks/" is 18 units: 18 + 255 + 1 + 239 is 513.
    await expect(page({ name: `${'a'.repeat(255)}/${'b'.repeat(239)}`, parent: parent.page.ref })).rejects.toThrow(
      'would be 513 UTF-16 units',
    );
    expect((await pages(storage)).map(p => p.name)).toEqual(['Runbooks']);
    const fits = await page({ name: `${'a'.repeat(255)}/${'b'.repeat(238)}`, parent: parent.page.ref });
    expect(fits.page.ref).toHaveLength(512);
  });

  it('creates a page whose returned ref is exactly 512, and a body link to it is stored', async () => {
    const { page, storage } = withStore();
    const created = await page({ name: `${'a'.repeat(255)}/${'b'.repeat(247)}` });
    expect(created.page.ref).toHaveLength(512);
    const linking = await page({ name: 'Linker', key: 'linker', body: `See [[${created.page.ref}]].` });
    expect(linking.unresolvedLinks).toBeUndefined();
    const store = (await storage.getStore('knowledge'))!;
    const links = await store.listPageLinks({ pageIds: [linking.page.id], direction: 'out', read: 'all' });
    expect(links.map(link => [link.fromPageId, link.toPageId, link.kind])).toEqual([
      [linking.page.id, created.page.id, 'body'],
    ]);
  });

  it('counts keys in characters, not UTF-16 code units, as MySQL does', async () => {
    const { page, storage } = withStore();
    // 250 characters is 500 UTF-16 units, so the 512 ref limit still fits.
    const accepted = await page({ name: `${'😀'.repeat(250)}/q` });
    expect(accepted.page.ref).toBe(`org:acme#${'😀'.repeat(250)}/q`);
    const before = (await pages(storage)).length;
    const refused = page({ name: `${'😀'.repeat(256)}/q` });
    await expect(refused).rejects.toThrow(`("${'😀'.repeat(20)}…" is 256)`);
    const message = await refused.catch((error: Error) => error.message);
    expect(message).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/);
    expect((await pages(storage)).length).toBe(before);
  });

  describe.each([
    ['with transactions', true],
    ['without transactions', false],
  ])('on a store %s', (_, transactions) => {
    it.each([
      ['a key with "#"', { key: 'C#' }, 'must not contain'],
      ['a key with "/"', { key: 'a/b' }, 'must not contain'],
      ['a description over the token cap', { description: 'word '.repeat(300) }, 'token limit'],
    ])('refuses a page with %s under missing parents without writing anything', async (_, leaf, problem) => {
      const { page, storage } = withStore();
      const store = (await storage.getStore('knowledge'))!;
      const capabilities = store.getCapabilities();
      vi.spyOn(store, 'getCapabilities').mockReturnValue({ ...capabilities, supportsTransactions: transactions });
      await expect(page({ name: 'p/q', ...leaf })).rejects.toThrow(problem);
      expect(await pages(storage)).toEqual([]);
    });
  });

  it('writes nothing when the store fails the page after making its parents', async () => {
    const { page, storage } = withStore();
    const store = (await storage.getStore('knowledge'))!;
    const realCreate = store.createPage.bind(store);
    vi.spyOn(store, 'createPage').mockImplementation(async input => {
      if (input.key === 'q') throw new Error('store down');
      return realCreate(input);
    });
    await expect(page({ name: 'p/r/q' })).rejects.toThrow('store down');
    expect(await pages(storage)).toEqual([]);
  });

  it('leaves the parents made so far on a store without transactions', async () => {
    const { page, storage } = withStore();
    const store = (await storage.getStore('knowledge'))!;
    const capabilities = store.getCapabilities();
    vi.spyOn(store, 'getCapabilities').mockReturnValue({ ...capabilities, supportsTransactions: false });
    const realCreate = store.createPage.bind(store);
    vi.spyOn(store, 'createPage').mockImplementation(async input => {
      if (input.key === 'q') throw new Error('store down');
      return realCreate(input);
    });
    await expect(page({ name: 'p/q' })).rejects.toThrow('store down');
    expect((await pages(storage)).map(p => p.name)).toEqual(['p']);
  });

  it('refuses a page another write creates at the same path at the same moment as already existing', async () => {
    const { page, storage } = withStore();
    await page({ name: 'P', key: 'p' });
    const store = (await storage.getStore('knowledge'))!;
    const realCreate = store.createPage.bind(store);
    let raced = false;
    vi.spyOn(store, 'createPage').mockImplementation(async input => {
      if (!raced && input.key === 'q') {
        raced = true;
        await realCreate({ ...input, name: 'Q by someone else' });
      }
      return realCreate(input);
    });
    await expect(page({ name: 'p/q' })).rejects.toThrow('"p/q" already exists at that path');
  });

  it.each([
    ['a//b', 'empty or blank'],
    ['/a', 'empty or blank'],
    ['a/', 'empty or blank'],
    [' /a', 'empty or blank'],
    [Array.from({ length: 101 }, (_, i) => `s${i}`).join('/'), 'more than 100 levels'],
    [`a/${'#'.repeat(171)}`, 'at most 512 characters'],
  ])('refuses %j before writing anything', async (name, problem) => {
    const { page, storage } = withStore();
    await page({ name: 'Existing', key: 'existing' });
    await expect(page({ name })).rejects.toThrow(problem);
    expect((await pages(storage)).map(p => p.name)).toEqual(['Existing']);
  });

  it('counts depth from parent', async () => {
    const { page, storage } = withStore();
    const deep = await page({ name: Array.from({ length: 99 }, (_, i) => `s${i}`).join('/') });
    await expect(page({ name: 'x/y', parent: deep.page.ref })).rejects.toThrow('more than 100 levels');
    expect(await pages(storage)).toHaveLength(99);
    await page({ name: 'x', parent: deep.page.ref });
    expect(await pages(storage)).toHaveLength(100);
  });

  it('refuses a page already at the path without creating anything', async () => {
    const { page, storage } = withStore();
    await page({ name: 'a/b' });
    await expect(page({ name: 'a/b' })).rejects.toThrow('already exists at that path');
    expect(await pages(storage)).toHaveLength(2);
  });

  it('refuses a parent with no key path before writing', async () => {
    const { page, storage } = withStore();
    const keyless = await page({ name: 'Notes' });
    await expect(page({ name: 'a/b', parent: keyless.page.id })).rejects.toThrow('has no key');
    expect(await pages(storage)).toHaveLength(1);
  });

  it('reuses a parent another write created between the lookup and the create', async () => {
    const { page, storage } = withStore();
    const store = (await storage.getStore('knowledge'))!;
    const realLookup = store.getPageByPath.bind(store);
    let lookups = 0;
    // The walk's lookup of "a" (after the preflight's) misses, and someone else makes "a" right then.
    vi.spyOn(store, 'getPageByPath').mockImplementation(async input => {
      if (input.read !== 'all' && input.path.join('/') === 'a' && ++lookups === 2) {
        await store.createPage({
          parentId: input.scopeId,
          key: 'a',
          name: 'A by someone else',
          provenance: { author: 'host' },
        });
        return null;
      }
      return realLookup(input);
    });
    const created = await page({ name: 'a/b' });
    // The preflight's, the walk's, and the re-read after the conflict.
    expect(lookups).toBe(3);
    expect(created.page.ref).toBe('org:acme#a/b');
    expect((await pages(storage)).map(p => p.name)).toEqual(['A by someone else', 'b']);
  });

  it('keeps a name without "/" as one page with no derived key', async () => {
    const { page, storage } = withStore();
    const created = await page({ name: 'Billing' });
    expect(created.page.name).toBe('Billing');
    expect((await pages(storage))[0]!.key).toBeUndefined();
  });

  it('keeps "/" in a title on edit', async () => {
    const { page } = withStore();
    const created = await page({ name: 'Plan', key: 'plan' });
    const edited = await page({ scope: undefined, page: created.page.id, name: 'Q3/Q4 plan' });
    expect(edited.page.name).toBe('Q3/Q4 plan');
  });
});

describe('Knowledge write feedback on unresolved links', () => {
  it('reports body links that match no page and leaves out the ones that resolve', async () => {
    const { page } = setup();
    const target = await page({ name: 'Refund policy', key: 'refund' });

    const created = await page({ name: 'Billing', body: 'See [[org:acme#refund]] and [[platform/runbooks/foo]].' });

    expect(target.unresolvedLinks).toBeUndefined();
    expect(created.unresolvedLinks).toEqual([{ ref: 'platform/runbooks/foo' }]);
    expect(created.hint).toContain('the ref a Knowledge result or pinned page shows');

    const edited = await page({ scope: undefined, page: created.page.id, body: 'See [[org:acme#refund]].' });
    expect(edited.unresolvedLinks).toBeUndefined();
  });

  it('reports note mentions that match no page', async () => {
    const { page, call } = setup();
    const billing = await page({ name: 'Billing', key: 'billing' });

    const note = await call('knowledge_note', {
      op: 'add',
      page: billing.page.id,
      text: 'Refunds follow [[org:acme#billing]], not [[policies/refund]].',
    });

    expect(note.unresolvedLinks).toEqual([{ ref: 'policies/refund' }]);
    expect(Object.values(note.note.mentions ?? {})).toHaveLength(1);
  });

  it('reports an ambiguous name with its readable candidates, and the write still lands', async () => {
    const { page, call } = setup();
    const a = await page({ name: 'Runbook', key: 'runbook-a' });
    const b = await page({ name: 'Runbook', key: 'runbook-b' });

    const created = await page({ name: 'Ops', body: 'Follow [[Runbook]].' });
    expect(created.page.ref).toBeDefined();
    expect(created.unresolvedLinks).toEqual([
      { ref: 'Runbook', candidates: expect.arrayContaining([a.page.ref, b.page.ref]) },
    ]);

    const note = await call('knowledge_note', { op: 'add', page: created.page.id, text: 'See [[Runbook]].' });
    expect(note.note.id).toBeDefined();
    expect(note.unresolvedLinks[0].candidates).toHaveLength(2);
  });

  it('reports a link to a page the run cannot read without revealing that it exists', async () => {
    const { page, other } = setup();
    const secret = await other.page({ scope: 'org:other', name: 'Secret plan', key: 'plan', body: 'Hidden.' });

    const created = await page({
      name: 'Billing',
      body: `See [[org:other#plan]], [[Secret plan]] and [[${secret.page.id}]].`,
    });
    const missing = await page({
      name: 'Billing 2',
      body: 'See [[org:other#nope]], [[No such plan]] and [[nope-id]].',
    });

    expect(created.unresolvedLinks).toEqual([
      { ref: 'org:other#plan' },
      { ref: 'Secret plan' },
      { ref: secret.page.id },
    ]);
    const shape = (result: any) =>
      JSON.stringify({ ...result, page: undefined }).replace(/\[\[[^\]]*\]\]|"ref":"[^"]*"/g, '');
    expect(shape(created)).toBe(shape(missing));
    expect(JSON.stringify(created)).not.toContain('Hidden');
  });

  it('counts links past the check cap even when every checked link resolves', async () => {
    const { page } = setup();
    const keys = Array.from({ length: 22 }, (_, i) => `p${i}`);
    for (const key of keys) await page({ name: `Page ${key}`, key });

    const created = await page({ name: 'Index', body: keys.map(key => `[[org:acme#${key}]]`).join(' ') });

    expect(created.unresolvedLinks).toBeUndefined();
    expect(created.hint).toBeUndefined();
    expect(created.uncheckedLinks).toBe(2);
  });

  it('resolves a name the way stored links do: the one page in the home scope wins', async () => {
    const knowledge = new Knowledge({ storage: new InMemoryStore(), scopes: knowledgeMemoryScopes(), tools: true });
    const both = caller(knowledge, ['org:acme', 'org:other']);
    await both.page({ name: 'Runbook', key: 'runbook' });
    await both.page({ scope: 'org:other', name: 'Runbook', key: 'runbook' });

    const created = await both.page({ name: 'Ops', body: 'Follow [[Runbook]].' });
    expect(created.unresolvedLinks).toBeUndefined();
    const elsewhere = await both.page({ scope: 'org:other', name: 'Ops', body: 'Follow [[Runbook]].' });
    expect(elsewhere.unresolvedLinks).toBeUndefined();
  });

  it('ignores a link written into an existing code fence by a range edit', async () => {
    const { page } = setup();
    const created = await page({ name: 'Snippets', body: 'Intro\n```\ncode here\n```\nOutro' });

    const edited = await page({
      page: created.page.id,
      scope: undefined,
      range: { start: { line: 3 }, end: { line: 3 } },
      expectedVersion: created.page.version,
      body: 'see [[nowhere]]',
    });
    expect(edited.page.version).toBeGreaterThan(created.page.version);
    expect(edited.unresolvedLinks).toBeUndefined();
  });

  it('keeps a committed write when its feedback lookups fail', async () => {
    const knowledge = new Knowledge({ storage: new InMemoryStore(), scopes: knowledgeMemoryScopes(), tools: true });
    const warn = vi.spyOn(knowledge['logger'], 'warn').mockImplementation(() => {});
    const { page } = caller(knowledge, ['org:acme']);
    await page({ name: 'Platform', key: 'platform' });
    const storage = await knowledge.getStorage();
    const findPagesByName = storage.findPagesByName.bind(storage);
    const getPageByPath = storage.getPageByPath.bind(storage);
    let failing = false;
    vi.spyOn(storage, 'findPagesByName').mockImplementation(async input =>
      failing ? Promise.reject(new Error('adapter down')) : findPagesByName(input),
    );
    vi.spyOn(storage, 'getPageByPath').mockImplementation(async input =>
      failing ? Promise.reject(new Error('adapter down')) : getPageByPath(input),
    );
    const createPage = storage.createPage.bind(storage);
    vi.spyOn(storage, 'createPage').mockImplementation(async input => {
      const created = await createPage(input);
      failing = true;
      return created;
    });

    const created = await page({ name: 'Platform', body: 'See [[Somewhere]].' });

    expect(created.page.name).toBe('Platform');
    expect(created.unresolvedLinks).toBeUndefined();
    expect(warn.mock.calls.flat().join('\n')).toContain('the write itself succeeded: Error: adapter down');
  });
});

it('links a 100-level UUID path and refuses level 101', async () => {
  const storage = new InMemoryStore();
  const knowledge = new Knowledge({ storage, scopes: knowledgeMemoryScopes(), tools: true });
  const { page } = caller(knowledge, ['org:acme']);
  const name = Array.from({ length: 100 }, (_, i) => `12345678-1234-1234-1234-${String(i).padStart(12, '0')}`).join(
    '/',
  );
  const created = await page({ name });
  expect(created.page.ref).toBe(`org:acme#${name}`);
  const linker = await page({ name: 'Linker', body: `[[${created.page.ref}]]` });
  const store = (await storage.getStore('knowledge'))!;
  expect(await store.listPageLinks({ pageIds: [linker.page.id], direction: 'out', read: 'all' })).toMatchObject([
    { toPageId: created.page.id },
  ]);
  await expect(page({ name: `${name}/extra` })).rejects.toThrow('more than 100 levels');
});
it('checks the full path at 8192 UTF-16 units before creating parents', async () => {
  const { page } = setup();
  const prefix = Array.from({ length: 31 }, (_, i) => String(i).padStart(255, 'k')).join('/');
  const name = `${prefix}/${'😀'.repeat(123)}a`;
  await expect(page({ name: name + 'b' })).rejects.toThrow('over the 8192');
  expect((await page({ name })).page.ref).toHaveLength(8192);
});
