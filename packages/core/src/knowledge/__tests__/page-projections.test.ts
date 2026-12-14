import { describe, expect, it } from 'vitest';
import { InMemoryStore } from '../../storage/mock';
import { knowledgeMemoryScopes } from '../declarations';
import { Knowledge } from '../index';

describe('page projections', () => {
  it('recomputes pins, counts and search results when a reader loses access', async () => {
    const scope = 'resource:lab';
    const storage = new InMemoryStore();
    const open = (role: 'owner' | 'viewer') =>
      new Knowledge({
        storage,
        tools: true,
        pinnedContext: { maxPins: 2 },
        scopes: { ...knowledgeMemoryScopes(), 'resource:$resourceId': { access: [{ principal: 'self', role }] } },
        propertySchemas: { records: { types: { sealed: { label: 'Private', sensitive: true } } } },
      });
    const owner = open('owner');
    const store = await owner.getStorage();
    const { page: hidden } = await owner.upsertPage({
      scope,
      path: 'a',
      name: 'A',
      schema: 'records',
      type: 'sealed',
      body: 'needle privateMarker',
    });
    const { page: visible } = await owner.upsertPage({ scope, path: 'b', name: 'B', body: 'needle publicMarker' });
    for (const page of [hidden, visible])
      await store.addPinAudience({ pageId: page.id, audience: [scope], createdBy: 'host' });
    const principals = [scope];
    expect(JSON.stringify(await owner.getPinnedContext({ principals }))).toContain('privateMarker');
    const viewer = open('viewer');
    const read = await viewer.readScopeFor(principals);
    const pins = JSON.stringify(await viewer.getPinnedContext({ principals }));
    expect(pins).toContain('publicMarker');
    expect(pins).not.toContain('privateMarker');
    const list = await store.listPages({ read, limit: 1 });
    expect(list.pages.map(p => p.id)).toEqual([visible.id]);
    expect(list.nextCursor).toBeFalsy();
    expect(await store.countChildPages({ parentIds: [visible.scopeId], read })).toEqual({ [visible.scopeId]: 1 });
    const tools = viewer.createTools({ principals });
    for (const [name, input] of [
      ['knowledge_search', { query: 'needle', limit: 1 }],
      ['knowledge_activity', { since: '2020-01-01' }],
      ['knowledge_list', { from: scope }],
    ] as const) {
      const output = JSON.stringify(await tools[name]!.execute!(input as never, {} as never));
      expect(output).not.toContain(hidden.id);
      expect(output).not.toContain('privateMarker');
      expect(output).toContain(name === 'knowledge_search' ? 'publicMarker' : 'B');
    }
  });
});
