import { estimateTokenCount } from 'tokenx';
import { describe, expect, it, vi } from 'vitest';
import { setRunAgentScopes } from '../../agent/scopes';
import { RequestContext } from '../../request-context';
import { InMemoryStore, KnowledgeUnsupportedCapabilityError } from '../../storage';
import { knowledgeMemoryScopes } from '../declarations';
import { Knowledge } from '../index';
import { KNOWLEDGE_LIST_LINKS_RESERVED_TOKENS } from '../page-tools';

function setup(maxTokens?: number) {
  const storage = new InMemoryStore();
  const knowledge = new Knowledge({
    storage,
    tools: maxTokens ? { read: { maxTokens }, write: true } : true,
    scopes: {
      ...knowledgeMemoryScopes(),
      'docs:$orgId': {
        belongsTo: 'org:$orgId',
        access: [{ principal: 'org:$orgId', role: 'viewer' }],
      },
      'team:$orgId:$teamId': {
        belongsTo: 'docs:$orgId',
        access: [{ principal: 'self', role: 'owner' }],
      },
    },
  });
  const tools = knowledge.createTools();
  const call = (held: string[], tool: string, input: Record<string, unknown>) => {
    const requestContext = new RequestContext();
    setRunAgentScopes(requestContext, held);
    return tools[tool]!.execute!(input as never, { requestContext, agent: { agentId: 'a' } } as never) as Promise<any>;
  };
  const write = (path: string, name: string, body?: string, scope = 'docs:acme') =>
    knowledge.upsertPage({ scope, path, name, ...(body ? { body } : {}) });
  return { knowledge, storage, call, write };
}

const ORG = ['org:acme'];
const TEAM = [...ORG, 'team:acme:secret'];

/** Guides links Deploy and Logging; Reference links Deploy; Deploy links the docs:acme scope page. */
async function site(maxTokens?: number) {
  const env = setup(maxTokens);
  const { call, write } = env;
  await write('guides', 'Guides', 'See [[docs:acme#guides/deploy]] and [[docs:acme#guides/logging]].');
  await write('guides/deploy', 'Deploy', 'Back to [[docs:acme]].');
  await write('guides/logging', 'Logging');
  await write('reference', 'Reference', 'How to [[docs:acme#guides/deploy|deploy]].');
  await call([...ORG, 'docs:acme', 'team:acme:secret'], 'knowledge_page', {
    op: 'write',
    page: 'team:acme:secret',
    body: 'Team notes.',
  });
  await write('plans', 'Plans', 'We ship [[docs:acme#guides/deploy]] first.', 'team:acme:secret');
  return env;
}

const byRef = (entries: any[]) => Object.fromEntries(entries.map(entry => [entry.ref, entry]));

describe('knowledge_list link counts', () => {
  it('shows how many readable pages link to each entry and how many it links to', async () => {
    const { call } = await site();
    const { entries } = await call(ORG, 'knowledge_list', { from: 'docs:acme', depth: 2 });
    const listed = byRef(entries);
    expect(listed['docs:acme#guides'].links).toEqual({ in: 0, out: 2 });
    expect(listed['docs:acme#guides/deploy'].links).toEqual({ in: 2, out: 1 });
    expect(listed['docs:acme#guides/logging'].links).toEqual({ in: 1, out: 0 });
    expect(listed['docs:acme#reference'].links).toEqual({ in: 0, out: 1 });
  });

  it('counts pages, not links: a label or a second link to the same page counts once', async () => {
    const { call, write } = await site();
    await write(
      'reference',
      'Reference',
      'How to [[docs:acme#guides/deploy|deploy]], again [[docs:acme#guides/deploy]].',
    );
    const top = byRef((await call(ORG, 'knowledge_list', { from: 'docs:acme' })).entries);
    expect(top['docs:acme#reference'].links).toEqual({ in: 0, out: 1 });
  });

  it('counts a scope page that a body links to', async () => {
    const { call } = await site();
    const { entries } = await call([...ORG, 'docs:acme'], 'knowledge_list', {});
    expect(byRef(entries)['docs:acme'].links).toEqual({ in: 1, out: 0 });
  });

  it('never counts a link from a page the agent cannot read', async () => {
    const { call } = await site();
    const outsider = byRef((await call(ORG, 'knowledge_list', { from: 'docs:acme#guides' })).entries);
    expect(outsider['docs:acme#guides/deploy'].links).toEqual({ in: 2, out: 1 });
    const member = byRef((await call(TEAM, 'knowledge_list', { from: 'docs:acme#guides' })).entries);
    expect(member['docs:acme#guides/deploy'].links).toEqual({ in: 3, out: 1 });
  });

  it('counts a held scope page over readable pages only, whatever it holds', async () => {
    const { call } = await site();
    await call([...ORG, 'docs:acme', 'team:acme:secret'], 'knowledge_page', {
      op: 'write',
      page: 'team:acme:secret',
      body: 'Our runbook: [[docs:acme#guides/deploy]].',
    });
    const member = byRef((await call(TEAM, 'knowledge_list', {})).entries);
    expect(member['team:acme:secret'].links).toEqual({ in: 0, out: 1 });
    const outsider = byRef((await call(ORG, 'knowledge_list', { from: 'docs:acme#guides' })).entries);
    expect(outsider['docs:acme#guides/deploy'].links).toEqual({ in: 2, out: 1 });
  });

  it('counts a timeline as one page however many of its items link', async () => {
    const { call } = await site();
    const log = await call(TEAM, 'knowledge_page', {
      op: 'write',
      scope: 'team:acme:secret',
      name: 'Deploy log',
      sequence: { orderBy: 'timeline' },
    });
    for (const title of ['Shipped v1', 'Shipped v2']) {
      await call(TEAM, 'knowledge_sequence', {
        op: 'append',
        in: log.page.ref,
        title,
        body: 'Followed [[docs:acme#guides/deploy]].',
        occurredAt: '2026-11-02T10:00:00Z',
      });
    }
    // Plans and the timeline link Deploy from the team scope, on top of Guides and Reference.
    const member = byRef((await call(TEAM, 'knowledge_list', { from: 'docs:acme#guides' })).entries);
    expect(member['docs:acme#guides/deploy'].links).toEqual({ in: 4, out: 1 });
    const team = byRef((await call(TEAM, 'knowledge_list', { from: 'team:acme:secret' })).entries);
    expect(team[log.page.ref].links).toEqual({ in: 0, out: 1 });
  });

  it('counts a note mention only when the agent can see the note', async () => {
    const { call, knowledge } = await site();
    await knowledge.addNote({
      scope: 'docs:acme',
      path: 'reference',
      text: 'Logging matters: [[docs:acme#guides/logging]].',
      stamps: ['team:acme:secret'],
    });
    const outsider = byRef((await call(ORG, 'knowledge_list', { from: 'docs:acme#guides' })).entries);
    expect(outsider['docs:acme#guides/logging'].links).toEqual({ in: 1, out: 0 });
    const member = byRef((await call(TEAM, 'knowledge_list', { from: 'docs:acme#guides' })).entries);
    expect(member['docs:acme#guides/logging'].links).toEqual({ in: 2, out: 0 });
  });

  it('drops a deleted page from the counts', async () => {
    const { call, knowledge } = await site();
    await knowledge.removePage({ scope: 'docs:acme', path: 'reference' });
    const listed = byRef((await call(ORG, 'knowledge_list', { from: 'docs:acme#guides' })).entries);
    expect(listed['docs:acme#guides/deploy'].links).toEqual({ in: 1, out: 1 });
  });

  it('leaves links out when a page has none, and on held scopes with no readable page', async () => {
    const { call, write } = await site();
    await write('guides/tracing', 'Tracing');
    const listed = byRef((await call(ORG, 'knowledge_list', { from: 'docs:acme#guides' })).entries);
    expect(listed['docs:acme#guides/tracing']).toEqual({
      ref: 'docs:acme#guides/tracing',
      name: 'Tracing',
      depth: 1,
      children: 0,
    });
    const held = (await call([...ORG, 'team:acme:empty'], 'knowledge_list', {})).entries;
    expect(held.find((entry: any) => entry.ref === 'team:acme:empty')).toMatchObject({ empty: true });
    expect(held.find((entry: any) => entry.ref === 'team:acme:empty').links).toBeUndefined();
  });

  it('counts with one store call for exactly the entries it returns, at any depth', async () => {
    const { call, storage } = await site();
    const store = (await storage.getStore('knowledge'))!;
    const counted = vi.spyOn(store, 'countPageLinks');
    const { entries } = await call(ORG, 'knowledge_list', { from: 'docs:acme', depth: 3 });
    expect(counted).toHaveBeenCalledTimes(1);
    const [input] = counted.mock.calls[0]!;
    expect(input.read).toBeDefined();
    expect(input.pageIds).toHaveLength(entries.length);
    expect(entries.every((entry: any) => entry.depth >= 1)).toBe(true);
    expect(entries.some((entry: any) => entry.depth === 2 && entry.links)).toBe(true);
  });

  it('counts only the entries a token cut returns, and pages each entry once', async () => {
    const { call, write, storage } = await site(100);
    for (let i = 0; i < 20; i++) {
      await write(`reference/api-${String(i).padStart(2, '0')}`, `API ${i}`, 'See [[docs:acme#guides/deploy]].');
    }
    const store = (await storage.getStore('knowledge'))!;
    const counted = vi.spyOn(store, 'countPageLinks');
    const seen: string[] = [];
    let cursor: string | undefined;
    let pages = 0;
    do {
      counted.mockClear();
      const page = await call(ORG, 'knowledge_list', {
        from: 'docs:acme#reference',
        ...(cursor ? { cursor } : {}),
      });
      pages++;
      expect(counted).toHaveBeenCalledTimes(1);
      expect(counted.mock.calls[0]![0].pageIds).toHaveLength(page.entries.length);
      expect(page.entries.every((entry: any) => entry.links?.out === 1)).toBe(true);
      expect(estimateTokenCount(JSON.stringify(page.entries))).toBeLessThanOrEqual(
        100 + estimateTokenCount(JSON.stringify(page.entries[0])),
      );
      seen.push(...page.entries.map((entry: any) => entry.ref));
      cursor = page.nextCursor;
    } while (cursor);
    expect(pages).toBeGreaterThan(1);
    expect(seen).toHaveLength(20);
    expect(new Set(seen).size).toBe(20);
  });

  it('reserves room for the largest link counts a store can return', () => {
    const largest = { links: { in: Number.MAX_SAFE_INTEGER, out: Number.MAX_SAFE_INTEGER } };
    expect(KNOWLEDGE_LIST_LINKS_RESERVED_TOKENS).toBeGreaterThanOrEqual(
      estimateTokenCount(JSON.stringify(largest).slice(1, -1)) + 1,
    );
  });

  it('lists without links and without a warning on a store that keeps no link index', async () => {
    const { call, storage, knowledge } = await site();
    const store = (await storage.getStore('knowledge'))!;
    vi.spyOn(store, 'countPageLinks').mockRejectedValue(new KnowledgeUnsupportedCapabilityError('countPageLinks'));
    const warn = vi.spyOn(knowledge['logger'], 'warn');
    const { entries } = await call(ORG, 'knowledge_list', { from: 'docs:acme#guides' });
    expect(entries.map((entry: any) => entry.ref)).toEqual(['docs:acme#guides/deploy', 'docs:acme#guides/logging']);
    expect(entries.some((entry: any) => 'links' in entry)).toBe(false);
    expect(warn).not.toHaveBeenCalled();
  });

  it('still lists, without links, and warns when counting fails', async () => {
    const { call, storage, knowledge } = await site();
    const store = (await storage.getStore('knowledge'))!;
    vi.spyOn(store, 'countPageLinks').mockRejectedValue(new Error('upstream returned 503'));
    const warn = vi.spyOn(knowledge['logger'], 'warn').mockImplementation(() => {});
    const { entries } = await call(ORG, 'knowledge_list', { from: 'docs:acme#guides' });
    expect(entries.map((entry: any) => entry.ref)).toEqual(['docs:acme#guides/deploy', 'docs:acme#guides/logging']);
    expect(entries.some((entry: any) => 'links' in entry)).toBe(false);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('upstream returned 503'));
  });
});
