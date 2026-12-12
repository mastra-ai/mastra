import { Knowledge, KnowledgeExclusiveScopeError, knowledgeMemoryScopes } from '@mastra/core/knowledge';
import { MastraCompositeStore } from '@mastra/core/storage';
import type { KnowledgeStorage } from '@mastra/core/storage';
import { beforeEach, describe, expect, it } from 'vitest';

type Tools = Record<string, { execute?: (input: never, context: never) => unknown }>;

/**
 * Keep-apart through the agent tools on a real store: a scope's `none` rule hides it, its pages, notes and
 * search hits from a denied principal even when another principal of the same run grants access, and a run
 * that holds two keys of one exclusive scope is refused before it reads anything.
 * `createStore` returns a fresh or cleared store each time.
 */
export function createKnowledgeKeepApartTests(createStore: () => Promise<KnowledgeStorage> | KnowledgeStorage): void {
  describe('Knowledge keep-apart: none rules and exclusive scopes (schema 4)', () => {
    let knowledge: Knowledge;
    const toolsFor = (principals: string[]) => knowledge.createTools({ principals }) as Tools;
    const call = (tools: Tools, tool: string, input: Record<string, unknown> = {}) =>
      Promise.resolve(tools[tool]!.execute!(input as never, {} as never)).catch(error => ({
        thrown: error,
      })) as Promise<any>;

    beforeEach(async () => {
      const store = await createStore();
      await store.init();
      await store.dangerouslyClearAll();
      const storage = new MastraCompositeStore({ id: 'keep-apart', domains: { knowledge: store } });
      knowledge = new Knowledge({
        storage,
        tools: true,
        scopes: {
          ...knowledgeMemoryScopes(),
          'audience:$orgId:public': {},
          'team:$orgId:$teamId': {
            belongsTo: 'org:$orgId',
            access: [
              { principal: 'self', role: 'owner' },
              { principal: 'org:$orgId', role: 'editor' },
              { principal: 'audience:$orgId:public', role: 'none' },
            ],
          },
          'client:$orgId:$clientId': {
            belongsTo: 'org:$orgId',
            access: [{ principal: 'self', role: 'editor' }],
            exclusive: true,
          },
        },
      });
      const eng = toolsFor(['org:acme', 'team:acme:eng']);
      await call(eng, 'knowledge_page', {
        op: 'write',
        name: 'Zephyr roadmap',
        key: 'zephyr-roadmap',
        scope: 'team:acme:eng',
        body: 'Zephyr ships in March.',
      });
      await call(eng, 'knowledge_note', { op: 'add', page: 'Zephyr roadmap', text: 'Zephyr budget is 40k.' });
    });

    it('lets the org read the team scope, and hides it from the same org run that also holds the public audience', async () => {
      const org = toolsFor(['org:acme']);
      const read = await call(org, 'knowledge_read', { page: 'Zephyr roadmap' });
      expect(JSON.stringify(read)).toContain('Zephyr ships in March.');
      const found = await call(org, 'knowledge_search', { query: 'Zephyr' });
      expect(JSON.stringify(found)).toContain('Zephyr roadmap');

      const denied = toolsFor(['org:acme', 'audience:acme:public']);
      for (const [tool, input] of [
        ['knowledge_read', { page: 'Zephyr roadmap' }],
        ['knowledge_read', { page: 'team:acme:eng' }],
        ['knowledge_search', { query: 'Zephyr' }],
        ['knowledge_search', { query: 'budget' }],
        ['knowledge_list', {}],
        ['knowledge_list', { from: 'org:acme', depth: 3 }],
      ] as const) {
        const output = await call(denied, tool, input);
        // A search miss echoes the query words back, so check its hits rather than the whole reply.
        if (tool === 'knowledge_search') expect(output.results, JSON.stringify(input)).toEqual([]);
        const result = JSON.stringify(tool === 'knowledge_search' ? { ...output, more: undefined } : output);
        expect(result, `${tool} ${JSON.stringify(input)}`).not.toMatch(/Zephyr|team:acme:eng|40k/);
      }
    });

    it('refuses writes into the hidden scope the same way as a missing one, and leaves it unchanged', async () => {
      const denied = toolsFor(['org:acme', 'audience:acme:public']);
      const write = await call(denied, 'knowledge_page', {
        op: 'write',
        name: 'Leak',
        key: 'leak',
        scope: 'team:acme:eng',
        body: 'should not land',
      });
      const missing = await call(denied, 'knowledge_page', {
        op: 'write',
        name: 'Leak',
        key: 'leak',
        scope: 'team:acme:nope',
        body: 'should not land',
      });
      expect(JSON.stringify(write)).not.toContain('should not land');
      expect(JSON.stringify(write).replaceAll('eng', 'X')).toBe(JSON.stringify(missing).replaceAll('nope', 'X'));
      const note = await call(denied, 'knowledge_note', { op: 'add', page: 'Zephyr roadmap', text: 'leaked note' });
      expect(JSON.stringify(note)).not.toMatch(/40k|March/);

      const owner = toolsFor(['team:acme:eng']);
      const after = JSON.stringify(await call(owner, 'knowledge_list', { from: 'team:acme:eng' }));
      expect(after).not.toContain('Leak');
      const page = JSON.stringify(await call(owner, 'knowledge_read', { page: 'Zephyr roadmap' }));
      expect(page).not.toContain('leaked note');
    });

    it('lets one client in, and refuses a run that holds two clients before it reads', async () => {
      const a = toolsFor(['org:acme', 'client:acme:a']);
      await call(a, 'knowledge_page', {
        op: 'write',
        name: 'Acme A terms',
        key: 'acme-a-terms',
        scope: 'client:acme:a',
        body: 'Net 30.',
      });
      expect(JSON.stringify(await call(a, 'knowledge_read', { page: 'Acme A terms' }))).toContain('Net 30.');

      const both = toolsFor(['client:acme:a', 'client:acme:b']);
      const result = await call(both, 'knowledge_read', { page: 'Acme A terms' });
      expect(JSON.stringify(result)).not.toContain('Net 30.');
      const error = result?.thrown ?? result?.error;
      expect(error instanceof KnowledgeExclusiveScopeError || /exclusive/i.test(JSON.stringify(result))).toBe(true);
    });
  });
}
