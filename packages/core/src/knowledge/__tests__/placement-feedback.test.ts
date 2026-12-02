import { describe, expect, it, vi } from 'vitest';
import { setRunAgentScopes } from '../../agent/scopes';
import { RequestContext } from '../../request-context';
import { InMemoryStore } from '../../storage';
import { MAX_KNOWLEDGE_PAGE_DEPTH } from '../../storage/domains/knowledge';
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

describe('knowledge_page feedback on a path given as a root page name', () => {
  it('names the full section when it exists, and following the move keeps the page id', async () => {
    const { page, call } = setup();
    const platform = await page({ name: 'Platform', key: 'platform' });
    await page({ name: 'Areas', key: 'areas', parent: platform.page.id });

    const created = await page({ name: 'platform/areas/x' });

    expect(created.page.name).toBe('platform/areas/x');
    expect(created.warning).toBe(
      '"platform/areas/x" was created at the root of org:acme. Section "org:acme#platform/areas" exists: move this page there with op "move", scope "org:acme", parent "org:acme#platform/areas", then edit its name to a plain title. Links that use its old name may need updating.',
    );
    const moved = await call('knowledge_page', {
      op: 'move',
      page: created.page.id,
      scope: 'org:acme',
      parent: 'org:acme#platform/areas',
    });
    expect(moved.page.id).toBe(created.page.id);
    const section = await call('knowledge_read', { page: 'org:acme#platform/areas' });
    expect(JSON.stringify(section)).toContain(created.page.id);
  });

  it('gives the generic warning when only a shallower section exists', async () => {
    const { page } = setup();
    await page({ name: 'Platform', key: 'platform' });
    const created = await page({ name: 'platform/areas/x' });
    expect(created.warning).toBe(
      '"platform/areas/x" was created at the root of org:acme; name is only a title, not a path. To nest a page, pass parent (a section\'s ref from a Knowledge result or pinned page) and a one-segment key.',
    );
  });

  it('names no section from a scope the run cannot read', async () => {
    const { page, other } = setup();
    const secret = await other.page({ scope: 'org:other', name: 'Platform', key: 'platform' });
    expect(secret.page.ref).toBe('org:other#platform');
    const created = await page({ name: 'platform/x' });
    expect(created.warning).not.toContain('org:other');
    expect(created.warning).not.toContain('Section');
    expect(created.warning).toContain('name is only a title, not a path');
  });

  it('does not warn for titles with "/" even when a section at their first segment exists', async () => {
    const { page } = setup();
    await page({ name: 'CI', key: 'CI' });
    await page({ name: 'Q3', key: 'Q3' });
    await page({ name: 'A', key: 'a' });
    await page({ name: 'Café', key: 'café' });
    for (const name of ['CI/CD', 'Q3/Q4 plan', 'a/b testing', 'café/menu']) {
      expect((await page({ name })).warning, name).toBeUndefined();
    }
  });

  it('suggests the section move for a lowercase title like "n/a" when section "n" exists', async () => {
    const { page } = setup();
    await page({ name: 'N', key: 'n' });
    expect((await page({ name: 'n/a' })).warning).toContain('Section "org:acme#n" exists: move this page there');
  });

  it('makes no section lookup for a plain title at the root', async () => {
    const storage = new InMemoryStore();
    const knowledge = new Knowledge({ storage, scopes: knowledgeMemoryScopes(), tools: true });
    const { page } = caller(knowledge, ['org:acme']);
    await page({ name: 'Seed', key: 'seed' });
    const lookups = vi.spyOn((await storage.getStore('knowledge'))!, 'getPageByPath');
    for (const name of ['Billing', 'a/b testing', 'café/menu']) {
      expect((await page({ name })).warning, name).toBeUndefined();
    }
    expect(lookups).not.toHaveBeenCalled();
  });

  it('does not warn for a title like "CI/CD"', async () => {
    const { page } = setup();
    expect((await page({ name: 'CI/CD' })).warning).toBeUndefined();
  });

  it('does not warn for a path-like name nested with parent and key', async () => {
    const { page } = setup();
    const runbooks = await page({ name: 'Runbooks', key: 'runbooks' });
    const nested = await page({ name: 'runbooks/deploy', key: 'deploy', parent: runbooks.page.ref });
    expect(nested.page.ref).toBe('org:acme#runbooks/deploy');
    expect(nested.warning).toBeUndefined();
  });

  it('makes at most one section lookup for a 200-segment name', async () => {
    const storage = new InMemoryStore();
    const knowledge = new Knowledge({ storage, scopes: knowledgeMemoryScopes(), tools: true });
    const { page } = caller(knowledge, ['org:acme']);
    await page({ name: 'Seed', key: 'seed' });
    const pages = await storage.getStore('knowledge');
    const lookups = vi.spyOn(pages!, 'getPageByPath');

    const created = await page({ name: Array.from({ length: 200 }, (_, i) => `s${i}`).join('/') });

    expect(created.page).toBeDefined();
    expect(created.warning).toContain('name is only a title, not a path');
    expect(lookups.mock.calls.length).toBeLessThanOrEqual(1);
  });

  it('still names a section one level above the maximum depth, and that move is accepted', async () => {
    const { page, call } = setup();
    const keys = Array.from({ length: MAX_KNOWLEDGE_PAGE_DEPTH - 1 }, (_, i) => `d${i}`);
    let parent: string | undefined;
    for (const key of keys)
      parent = (await page({ name: key.toUpperCase(), key, ...(parent ? { parent } : {}) })).page.id;
    const section = `org:acme#${keys.join('/')}`;

    const created = await page({ name: `${keys.join('/')}/leaf` });

    expect(created.warning).toContain(`Section "${section}" exists`);
    const moved = await call('knowledge_page', {
      op: 'move',
      page: created.page.id,
      scope: 'org:acme',
      parent: section,
    });
    expect(moved.page.id).toBe(created.page.id);
  });

  it('gives the generic warning when the section is already at the maximum page depth', async () => {
    const { page, call } = setup();
    const keys = Array.from({ length: MAX_KNOWLEDGE_PAGE_DEPTH }, (_, i) => `d${i}`);
    let parent: string | undefined;
    for (const key of keys)
      parent = (await page({ name: key.toUpperCase(), key, ...(parent ? { parent } : {}) })).page.id;
    const section = `org:acme#${keys.join('/')}`;
    expect((await call('knowledge_read', { page: section })).page.ref).toBe(section);

    const created = await page({ name: `${keys.join('/')}/leaf` });

    await expect(
      call('knowledge_page', { op: 'move', page: created.page.id, scope: 'org:acme', parent: section }),
    ).rejects.toThrow(`more than ${MAX_KNOWLEDGE_PAGE_DEPTH} levels`);
    expect(created.warning).not.toContain('Section');
    expect(created.warning).toContain('name is only a title, not a path');
  });

  it('gives the generic warning when the section ref is the created page itself', async () => {
    const { page } = setup();
    const created = await page({ name: 'billing/refunds', key: 'billing' });
    expect(created.page.ref).toBe('org:acme#billing');
    expect(created.warning).not.toContain('Section');
    expect(created.warning).toContain('name is only a title, not a path');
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

    const created = await page({ name: 'platform/x', body: 'See [[Somewhere]].' });

    expect(created.page.name).toBe('platform/x');
    expect(created.warning).toBeUndefined();
    expect(created.unresolvedLinks).toBeUndefined();
    expect(warn.mock.calls.flat().join('\n')).toContain('the write itself succeeded: Error: adapter down');
  });
});
