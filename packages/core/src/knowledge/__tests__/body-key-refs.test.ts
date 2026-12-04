import { describe, expect, it } from 'vitest';
import { setRunAgentScopes } from '../../agent/scopes';
import { RequestContext } from '../../request-context';
import { InMemoryStore } from '../../storage';
import { knowledgeMemoryScopes } from '../declarations';
import { Knowledge } from '../index';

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

  return { call, create, out, body, layout };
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
      { ref: 'nobody-here', candidates: [] },
    ]);
  });
});
