import { describe, expect, it } from 'vitest';
import { setRunAgentScopes } from '../../agent/scopes';
import { RequestContext } from '../../request-context';
import { InMemoryStore } from '../../storage';
import { MAX_KNOWLEDGE_PAGE_LIST_LIMIT } from '../../storage/domains/knowledge';
import { knowledgeMemoryScopes } from '../declarations';
import { Knowledge } from '../index';
import { MAX_KNOWLEDGE_KEY_REF_LOOKUPS } from '../links';

const memory = knowledgeMemoryScopes();

function setup() {
  const storage = new InMemoryStore();
  const knowledge = new Knowledge({
    storage,
    tools: true,
    scopes: {
      ...memory,
      'org:$orgId': { ...memory['org:$orgId'], access: [{ principal: 'self', role: 'owner' }] },
    },
  });
  const tools = knowledge.createTools();
  const requestContext = new RequestContext();
  setRunAgentScopes(requestContext, ['org:acme']);
  const context = { requestContext, agent: { agentId: 'a', resourceId: 'u-1', threadId: 't-1' } };
  const call = (input: Record<string, unknown>) =>
    tools.knowledge_page!.execute!({ op: 'write', ...input } as never, context as never) as Promise<any>;
  /** Writes as another user, whose resource scope the default caller can't read. */
  const callAs = (resourceId: string, input: Record<string, unknown>) =>
    tools.knowledge_page!.execute!(
      { op: 'write', ...input } as never,
      { requestContext, agent: { agentId: 'a', resourceId, threadId: `t-${resourceId}` } } as never,
    ) as Promise<any>;
  const create = async (name: string, key: string, parent?: string, body = '') =>
    (await call({ scope: 'org:acme', name, key, body, ...(parent ? { parent } : {}) })).page;
  const out = async (pageId: string) =>
    (
      await (await storage.getStore('knowledge'))!.listPageLinks({ pageIds: [pageId], read: 'all', direction: 'out' })
    ).map(link => link.toPageId);
  const body = async (pageId: string) =>
    (await (await storage.getStore('knowledge'))!.getPage({ id: pageId, read: 'all' }))!.body;

  /** The demo layout: docs pages named like concept keys, concepts and people under a map folder. */
  const layout = async () => {
    await create('docs', 'docs');
    const docsKnowledge = await create('knowledge', 'knowledge', 'org:acme#docs');
    const docsOverview = await create('Knowledge', 'overview', 'org:acme#docs/knowledge');
    await create('Map', 'map');
    await create('Concepts', 'concepts', 'org:acme#map');
    await create('People', 'people', 'org:acme#map');
    const concept = await create('Concept: Knowledge', 'knowledge', 'org:acme#map/concepts');
    const abhi = await create('Abhi Aiyer', 'abhi-aiyer', 'org:acme#map/people');
    return { docsKnowledge, docsOverview, concept, abhi };
  };

  /** Counts the lookups the key search spends: paths checked and pages of children listed. */
  const countLookups = async () => {
    const store = (await storage.getStore('knowledge'))!;
    const counted = { paths: 0, lists: 0 };
    const byPaths = store.getPagesByPaths!.bind(store);
    const byPath = store.getPageByPath.bind(store);
    const list = store.listChildPages.bind(store);
    store.getPagesByPaths = async input => ((counted.paths += input.paths.length), byPaths(input));
    store.getPageByPath = async input => ((counted.paths += 1), byPath(input));
    store.listChildPages = async input => ((counted.lists += 1), list(input));
    return counted;
  };

  return { knowledge, storage, call, callAs, create, out, body, layout, countLookups };
}

describe('knowledge_page write: [[key]] links', () => {
  it('rewrites a bare key to the one nearby page with that key, even when the name is ambiguous', async () => {
    const { call, out, body, layout } = setup();
    const { concept, abhi } = await layout();

    const result = await call({
      scope: 'org:acme',
      parent: 'org:acme#map/people',
      key: 'tyler',
      name: 'Tyler',
      body: 'Works on [[knowledge]] with [[abhi-aiyer]]. Code `[[knowledge]]` stays.',
    });

    expect(await body(result.page.id)).toBe(
      'Works on [[org:acme#map/concepts/knowledge]] with [[org:acme#map/people/abhi-aiyer]]. Code `[[knowledge]]` stays.',
    );
    expect((await out(result.page.id)).sort()).toEqual([concept.id, abhi.id].sort());
    expect(result.rewrittenLinks).toEqual([
      { ref: 'knowledge', to: 'org:acme#map/concepts/knowledge' },
      { ref: 'abhi-aiyer', to: 'org:acme#map/people/abhi-aiyer' },
    ]);
    expect(result.unresolvedLinks).toBeUndefined();
  });

  it('rewrites on edit too, from the edited page folder', async () => {
    const { call, create, out, body, layout } = setup();
    const { abhi } = await layout();
    const page = await create('Concept: Memory', 'memory', 'org:acme#map/concepts', 'First.');

    await call({ page: page.id, expectedVersion: page.version, body: 'Ask [[abhi-aiyer]].' });

    expect(await body(page.id)).toBe('Ask [[org:acme#map/people/abhi-aiyer]].');
    expect(await out(page.id)).toEqual([abhi.id]);
  });

  it('on a range edit, rewrites only links in the new text and keeps links written before', async () => {
    const { call, create, body, layout } = setup();
    await layout();
    const page = await create('Concept: Memory', 'memory', 'org:acme#map/concepts', 'See [[later]].\nTwo.\nThree.');
    await create('Lena Later', 'later', 'org:acme#map/people');

    const result = await call({
      page: page.id,
      expectedVersion: page.version,
      range: { start: { line: 3 }, end: { line: 3 } },
      body: 'Ask [[abhi-aiyer]].',
    });

    expect(await body(page.id)).toBe('See [[later]].\nTwo.\nAsk [[org:acme#map/people/abhi-aiyer]].');
    expect(result.rewrittenLinks).toEqual([{ ref: 'abhi-aiyer', to: 'org:acme#map/people/abhi-aiyer' }]);
    // The saved body is checked whole, so the older bare link is reported, not rewritten.
    expect(result.unresolvedLinks).toEqual([{ ref: 'later' }]);
  });

  it('on a range edit inside a code fence opened above it, leaves the link as code', async () => {
    const { call, create, body, layout } = setup();
    await layout();
    const page = await create('Concept: Memory', 'memory', 'org:acme#map/concepts', '```\nold\n```');

    const result = await call({
      page: page.id,
      expectedVersion: page.version,
      range: { start: { line: 2 }, end: { line: 2 } },
      body: '[[abhi-aiyer]]',
    });

    expect(await body(page.id)).toBe('```\n[[abhi-aiyer]]\n```');
    expect(result.rewrittenLinks).toBeUndefined();
  });

  it('leaves links that already resolve as written', async () => {
    const { call, body, layout } = setup();
    const { abhi } = await layout();

    const result = await call({
      scope: 'org:acme',
      parent: 'org:acme#map/people',
      key: 'shane',
      name: 'Shane',
      body: `See [[Abhi Aiyer]] and [[${abhi.id}]].`,
    });

    expect(await body(result.page.id)).toBe(`See [[Abhi Aiyer]] and [[${abhi.id}]].`);
    expect(result.rewrittenLinks).toBeUndefined();
    expect(result.unresolvedLinks).toBeUndefined();
  });

  it('prefers the key nearest the page', async () => {
    const { call, create, body, layout } = setup();
    await layout();
    await create('Concept: Evals', 'evals', 'org:acme#map/concepts');
    await create('Evals (person)', 'evals', 'org:acme#map/people');

    const result = await call({
      scope: 'org:acme',
      parent: 'org:acme#map/people',
      key: 'romain',
      name: 'Romain',
      body: 'Owns [[evals]].',
    });

    expect(await body(result.page.id)).toBe('Owns [[org:acme#map/people/evals]].');
  });

  it('reports a key two equally near pages share, and a ref that names nothing, without changing the body', async () => {
    const { call, create, body, layout } = setup();
    await layout();
    await create('Concept: Evals', 'evals', 'org:acme#map/concepts');
    await create('Evals (person)', 'evals', 'org:acme#map/people');

    const result = await call({
      scope: 'org:acme',
      parent: 'org:acme#map',
      key: 'romain',
      name: 'Romain',
      body: 'Owns [[evals]], not [[nobody-here]].',
    });

    expect(await body(result.page.id)).toBe('Owns [[evals]], not [[nobody-here]].');
    expect(result.rewrittenLinks).toBeUndefined();
    expect(result.unresolvedLinks).toEqual([
      { ref: 'evals', candidates: ['org:acme#map/concepts/evals', 'org:acme#map/people/evals'] },
      { ref: 'nobody-here' },
    ]);
  });

  it('finds a key below the 101st sibling folder, paging through the children', async () => {
    const { call, create, body } = setup();
    await create('Hub', 'hub');
    for (let i = 0; i <= MAX_KNOWLEDGE_PAGE_LIST_LIMIT; i++) await create(`Folder ${i}`, `f${i}`, 'org:acme#hub');
    await create('Deep', 'deep-key', `org:acme#hub/f${MAX_KNOWLEDGE_PAGE_LIST_LIMIT}`);

    const result = await call({
      scope: 'org:acme',
      parent: 'org:acme#hub',
      key: 'w',
      name: 'W',
      body: 'See [[deep-key]].',
    });

    expect(await body(result.page.id)).toBe(`See [[org:acme#hub/f${MAX_KNOWLEDGE_PAGE_LIST_LIMIT}/deep-key]].`);
    expect(result.unresolvedLinks).toBeUndefined();
  });

  it('stops at its lookup budget and marks the refs it could not finish incomplete', async () => {
    const { call, create, countLookups } = setup();
    await create('Hub', 'hub');
    for (let i = 0; i < 41; i++) await create(`Folder ${i}`, `f${i}`, 'org:acme#hub');
    const refs = Array.from({ length: 20 }, (_, i) => `missing-${i}`);
    const counted = await countLookups();

    const result = await call({
      scope: 'org:acme',
      parent: 'org:acme#hub',
      key: 'w',
      name: 'W',
      body: refs.map(ref => `[[${ref}]]`).join(' '),
    });

    expect(counted.paths + counted.lists).toBeLessThanOrEqual(MAX_KNOWLEDGE_KEY_REF_LOOKUPS);
    expect(result.unresolvedLinks).toEqual(refs.map(ref => ({ ref, candidates: [], incomplete: true })));
  });

  it('stops listing children once their lookups could not fit the budget, and checks no paths', async () => {
    const { call, create, countLookups } = setup();
    await create('Hub', 'hub');
    for (let i = 0; i <= 2 * MAX_KNOWLEDGE_PAGE_LIST_LIMIT; i++) await create(`Folder ${i}`, `f${i}`, 'org:acme#hub');
    const counted = await countLookups();

    const result = await call({
      scope: 'org:acme',
      parent: 'org:acme#hub',
      key: 'w',
      name: 'W',
      body: '[[missing-a]] [[missing-b]]',
    });

    // One page of 100 folders: 2 refs × 101 folders already needs more than the 199 lookups left,
    // so it lists no further and checks no candidate paths (the one path is the write's own parent).
    expect(counted).toEqual({ paths: 1, lists: 1 });
    expect(result.unresolvedLinks).toEqual([
      { ref: 'missing-a', candidates: [], incomplete: true },
      { ref: 'missing-b', candidates: [], incomplete: true },
    ]);
  });

  it('reports a link to a page the writer cannot read exactly like a link to no page', async () => {
    const { call, callAs, body } = setup();
    const hidden = (await callAs('u-2', { scope: 'resource:u-2', key: 'plans', name: 'Hidden Plans', body: '' })).page;
    await callAs('u-2', { scope: 'resource:u-2', key: 'twin', name: 'Twin', body: '' });
    await call({ scope: 'resource:u-1', key: 'twin', name: 'Twin', body: '' });

    const result = await call({
      scope: 'org:acme',
      key: 'w',
      name: 'W',
      body: [
        `[[resource:u-2#plans]] [[resource:u-2#absent]]`,
        `[[${hidden.id}]] [[01ZZZZZZZZZZZZZZZZZZZZZZZZ]]`,
        `[[Hidden Plans]] [[Absent Plans]]`,
        `[[plans]] [[absent]]`,
        `[[Twin]]`,
      ].join('\n'),
    });

    // Only the u-1 "Twin" is readable, so that name names one page; the hidden ones name none.
    expect(result.unresolvedLinks).toEqual([
      { ref: 'resource:u-2#plans' },
      { ref: 'resource:u-2#absent' },
      { ref: hidden.id },
      { ref: '01ZZZZZZZZZZZZZZZZZZZZZZZZ' },
      { ref: 'Hidden Plans' },
      { ref: 'Absent Plans' },
      { ref: 'plans' },
      { ref: 'absent' },
    ]);
    expect(result.rewrittenLinks).toBeUndefined();
    expect(await body(result.page.id)).toContain('[[resource:u-2#plans]] [[resource:u-2#absent]]');
    expect(await body(result.page.id)).toContain('[[plans]] [[absent]]');
  });

  it('does not report a link to the page being created as unresolved', async () => {
    const { call, layout } = setup();
    await layout();

    const result = await call({
      scope: 'org:acme',
      parent: 'org:acme#map/people',
      key: 'topic',
      name: 'Topic',
      body: 'This is [[org:acme#map/people/topic]].',
    });

    expect(result.unresolvedLinks).toBeUndefined();
  });

  it("leaves a link by the new page's own name for the page itself, not a nearby page with that key", async () => {
    const { call, create, body } = setup();
    await create('Hub', 'hub');
    await create('Existing topic', 'topic', 'org:acme#hub');

    const result = await call({
      scope: 'org:acme',
      parent: 'org:acme#hub',
      key: 'new',
      name: 'topic',
      body: 'Me: [[topic]].',
    });

    expect(await body(result.page.id)).toBe('Me: [[topic]].');
    expect(result.rewrittenLinks).toBeUndefined();
    expect(result.unresolvedLinks).toBeUndefined();
  });

  it('on an edit that renames a page, leaves a link by its new name for the page itself, not a nearby page with that key', async () => {
    const { call, create, body, storage } = setup();
    await create('Hub', 'hub');
    await create('Existing topic', 'topic', 'org:acme#hub');
    const page = await create('Draft', 'draft', 'org:acme#hub', 'First.');

    const result = await call({ page: page.id, expectedVersion: page.version, name: 'topic', body: 'Me: [[topic]].' });

    expect(await body(page.id)).toBe('Me: [[topic]].');
    expect(result.rewrittenLinks).toBeUndefined();
    expect(result.unresolvedLinks).toBeUndefined();
    // The index row for [[topic]] points at the renamed page itself.
    const store = (await storage.getStore('knowledge'))!;
    expect(await store.listPageBodyLinkSourcesByRef!({ refs: ['topic'], toPageIds: [page.id] })).toEqual([page.id]);
  });

  it("rewrites a bare link to the new page's own key to its full ref, not a nearby page with that key", async () => {
    const { call, create, body, storage } = setup();
    await create('Hub', 'hub');
    await create('Sub', 'sub', 'org:acme#hub');
    await create('Elsewhere', 'topic', 'org:acme#hub/sub');

    const result = await call({
      scope: 'org:acme',
      parent: 'org:acme#hub',
      key: 'topic',
      name: 'Main',
      body: 'Me: [[topic]].',
    });

    expect(await body(result.page.id)).toBe('Me: [[org:acme#hub/topic]].');
    expect(result.rewrittenLinks).toEqual([{ ref: 'topic', to: 'org:acme#hub/topic' }]);
    const store = (await storage.getStore('knowledge'))!;
    expect(
      await store.listPageBodyLinkSourcesByRef!({ refs: ['org:acme#hub/topic'], toPageIds: [result.page.id] }),
    ).toEqual([result.page.id]);
  });

  it("matches the new page's own key exactly, as path lookups do, so a key differing in case still finds its page", async () => {
    const { call, create, body } = setup();
    await create('Hub', 'hub');
    await create('Other', 'Topic', 'org:acme#hub');

    const result = await call({
      scope: 'org:acme',
      parent: 'org:acme#hub',
      key: 'topic',
      name: 'Main',
      body: 'Them: [[Topic]]. Me: [[topic]].',
    });

    expect(await body(result.page.id)).toBe('Them: [[org:acme#hub/Topic]]. Me: [[org:acme#hub/topic]].');
    expect(result.rewrittenLinks).toEqual([
      { ref: 'topic', to: 'org:acme#hub/topic' },
      { ref: 'Topic', to: 'org:acme#hub/Topic' },
    ]);
  });

  it('on an edit that renames a page away from a shared name, leaves the link for the page left with that name', async () => {
    const { call, create, body, out } = setup();
    await create('Hub', 'hub');
    const p = await create('topic', 'p', 'org:acme#hub', 'First.');
    const q = await create('topic', 'q', 'org:acme#hub');
    await create('Other', 'topic', 'org:acme#hub');

    const result = await call({ page: p.id, expectedVersion: p.version, name: 'Final', body: 'See [[topic]].' });

    expect(await body(p.id)).toBe('See [[topic]].');
    expect(result.rewrittenLinks).toBeUndefined();
    expect(await out(p.id)).toEqual([q.id]);
  });

  it('leaves a key whose only match has a full ref longer than the index keeps as written, listing the match', async () => {
    const { knowledge, call, body } = setup();
    // Agent creates refuse a ref past the index's 512, so a host write makes the legacy page.
    const x = 'x'.repeat(255);
    const long = `${x}/${'y'.repeat(255)}`;
    await knowledge.upsertPage({ scope: 'org:acme', path: `${long}/topic`, name: 'Long topic' });

    const result = await call({
      scope: 'org:acme',
      parent: `org:acme#${x}`,
      key: 'w',
      name: 'W',
      body: 'See [[topic]].',
    });

    expect(await body(result.page.id)).toBe('See [[topic]].');
    expect(result.unresolvedLinks).toEqual([{ ref: 'topic', candidates: [`org:acme#${long}/topic`] }]);
  });

  it('reports a link by the new page\'s own name when the name holds "#", since the index reads it as a path', async () => {
    const { call, out } = setup();

    const result = await call({ scope: 'org:acme', key: 'api-v2', name: 'API#v2', body: 'Me: [[API#v2]].' });

    expect(result.unresolvedLinks).toEqual([{ ref: 'API#v2' }]);
    expect(await out(result.page.id)).toEqual([]);
  });

  it('leaves a key whose only match sits under a key with a backtick pair as written, listing the match', async () => {
    const { knowledge, call, body } = setup();
    // Agent creates refuse a key a [[link]] can't hold, so a host write makes the legacy page.
    await knowledge.upsertPage({ scope: 'org:acme', path: 'folder`tail`/topic', name: 'Odd topic' });

    const result = await call({ scope: 'org:acme', key: 'w', name: 'W', body: 'See [[topic]].' });

    expect(await body(result.page.id)).toBe('See [[topic]].');
    expect(result.rewrittenLinks).toBeUndefined();
    expect(result.unresolvedLinks).toEqual([{ ref: 'topic', candidates: ['org:acme#folder`tail`/topic'] }]);
  });

  it('leaves a key whose only match sits under a key with "]" as written, listing the match', async () => {
    const { knowledge, call, body } = setup();
    // Agent creates refuse a key a [[link]] can't hold, so a host write makes the legacy page.
    await knowledge.upsertPage({ scope: 'org:acme', path: 'folder]]tail/topic', name: 'Odd topic' });

    const result = await call({ scope: 'org:acme', key: 'w', name: 'W', body: 'See [[topic]].' });

    expect(await body(result.page.id)).toBe('See [[topic]].');
    expect(result.rewrittenLinks).toBeUndefined();
    expect(result.unresolvedLinks).toEqual([{ ref: 'topic', candidates: ['org:acme#folder]]tail/topic'] }]);
  });

  it('treats a fence closed by a longer fence as closed, so links after it are prose', async () => {
    const { call, body, layout } = setup();
    await layout();

    const result = await call({
      scope: 'org:acme',
      parent: 'org:acme#map/people',
      key: 'w',
      name: 'W',
      body: '~~~\ncode\n~~~~\n[[abhi-aiyer]]',
    });

    expect(await body(result.page.id)).toBe('~~~\ncode\n~~~~\n[[org:acme#map/people/abhi-aiyer]]');
  });

  it('rewrites a name the writer resolves but the link index finds ambiguous', async () => {
    const { call, callAs, create, out, body } = setup();
    await callAs('u-2', { scope: 'resource:u-2', key: 'glossary', name: 'glossary', body: '' });
    await call({ scope: 'resource:u-1', key: 'glossary', name: 'glossary', body: '' });
    await create('Hub', 'hub');
    const terms = await create('Terms', 'glossary', 'org:acme#hub');

    const result = await call({
      scope: 'org:acme',
      parent: 'org:acme#hub',
      key: 'w',
      name: 'W',
      body: 'See [[glossary]].',
    });

    expect(await body(result.page.id)).toBe('See [[org:acme#hub/glossary]].');
    expect(await out(result.page.id)).toEqual([terms.id]);
    expect(result.rewrittenLinks).toEqual([{ ref: 'glossary', to: 'org:acme#hub/glossary' }]);
  });

  it('rewrites a name only an unreadable page has to the readable page keyed with it', async () => {
    const { call, callAs, create, out, body } = setup();
    await callAs('u-2', { scope: 'resource:u-2', key: 'roadmap', name: 'roadmap', body: '' });
    await create('Hub', 'hub');
    const plan = await create('Plan', 'roadmap', 'org:acme#hub');

    const result = await call({
      scope: 'org:acme',
      parent: 'org:acme#hub',
      key: 'w',
      name: 'W',
      body: 'See [[roadmap]].',
    });

    expect(await body(result.page.id)).toBe('See [[org:acme#hub/roadmap]].');
    expect(await out(result.page.id)).toEqual([plan.id]);
  });
});
