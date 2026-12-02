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

describe('knowledge_page feedback on a path given as a root page name', () => {
  it('gives the generic nesting guidance for a key-shaped root name', async () => {
    const { page } = setup();
    const created = await page({ name: 'platform/areas/x' });
    expect(created.page.name).toBe('platform/areas/x');
    expect(created.warning).toBe(
      '"platform/areas/x" was created at the root of org:acme; name is only a title, not a path. To nest a page, pass parent (a section\'s ref from a Knowledge result or pinned page) and a one-segment key. To fix this page, move it under the right parent with op "move" (moving needs editor on the scope).',
    );
  });

  it('does not warn for titles with "/" that are not key-shaped, even when a section at their first segment exists', async () => {
    const { page } = setup();
    for (const [name, key] of [
      ['CI', 'CI'],
      ['Q3', 'Q3'],
      ['A', 'a'],
      ['Café', 'café'],
    ])
      await page({ name, key });
    for (const name of ['CI/CD', 'Q3/Q4 plan', 'a/b testing', 'café/menu']) {
      expect((await page({ name })).warning, name).toBeUndefined();
    }
  });

  it('makes no store lookup for the warning, whatever the name', async () => {
    const storage = new InMemoryStore();
    const knowledge = new Knowledge({ storage, scopes: knowledgeMemoryScopes(), tools: true });
    const { page } = caller(knowledge, ['org:acme']);
    await page({ name: 'Platform', key: 'platform' });
    const lookups = vi.spyOn((await storage.getStore('knowledge'))!, 'getPageByPath');
    for (const name of ['Billing', 'a/b testing', 'café/menu', 'platform/x']) await page({ name });
    expect(lookups).not.toHaveBeenCalled();
  });

  it('does not warn for a path-like name nested with parent and key', async () => {
    const { page } = setup();
    const runbooks = await page({ name: 'Runbooks', key: 'runbooks' });
    const nested = await page({ name: 'runbooks/deploy', key: 'deploy', parent: runbooks.page.ref });
    expect(nested.page.ref).toBe('org:acme#runbooks/deploy');
    expect(nested.warning).toBeUndefined();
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
    expect(created.warning).toContain('name is only a title, not a path');
    expect(created.unresolvedLinks).toBeUndefined();
    expect(warn.mock.calls.flat().join('\n')).toContain('the write itself succeeded: Error: adapter down');
  });
});
