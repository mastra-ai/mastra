import { describe, expect, it } from 'vitest';
import { LibSQLStore } from '../../../../../stores/libsql/src';
import { Knowledge } from '../index';

describe('host belongsTo placement', () => {
  it.each(['upsert', 'move', 'stamp'] as const)(
    'places a host %s scope under its uniquely bound parent before an agent run',
    async operation => {
      const storage = new LibSQLStore({ id: 'host-placement', url: ':memory:' });
      try {
        const knowledge = new Knowledge({
          storage,
          scopes: {
            'org:$orgId': { access: [{ principal: 'self', role: 'owner' }] },
            'docs:$orgId': { belongsTo: 'org:$orgId', access: [{ principal: 'org:$orgId', role: 'viewer' }] },
          },
        });
        if (operation === 'upsert') {
          await knowledge.upsertPage({ scope: 'docs:acme', path: 'guide', name: 'Guide', body: 'Hello' });
        } else {
          await knowledge.upsertPage({ scope: 'org:other', path: 'guide', name: 'Guide' });
          if (operation === 'move') {
            await knowledge.movePage({ scope: 'org:other', path: 'guide', toScope: 'docs:acme' });
          } else {
            await knowledge.addNote({ scope: 'org:other', path: 'guide', text: 'Note', stamps: ['docs:acme'] });
          }
        }
        const store = await knowledge.getStorage();
        const scopes = await store.getScopesByAddress(['docs:acme', 'org:acme']);
        const parent = scopes.find(scope => scope.address === 'org:acme');
        expect(parent).toBeDefined();
        expect(scopes.find(scope => scope.address === 'docs:acme')?.parentId).toBe(parent!.id);
      } finally {
        await storage.close();
      }
    },
  );

  it('places a chain of bound parents and leaves a scope with an unbound parent unplaced', async () => {
    const storage = new LibSQLStore({ id: 'host-placement-chain', url: ':memory:' });
    try {
      const knowledge = new Knowledge({
        storage,
        scopes: {
          'org:$orgId': { access: [{ principal: 'self', role: 'owner' }] },
          'user:$userId': { belongsTo: 'org:$orgId', access: [{ principal: 'self', role: 'owner' }] },
          'team:$orgId:$teamId': { belongsTo: 'org:$orgId', access: [{ principal: 'self', role: 'owner' }] },
          'docs:$orgId:$teamId': { belongsTo: 'team:$orgId:$teamId', access: [{ principal: 'self', role: 'owner' }] },
        },
      });
      await knowledge.upsertPage({ scope: 'user:dana', path: 'guide', name: 'Guide' });
      await knowledge.upsertPage({ scope: 'docs:acme:core', path: 'guide', name: 'Guide' });
      const store = await knowledge.getStorage();
      const scopes = await store.getScopesByAddress(['user:dana', 'docs:acme:core', 'team:acme:core', 'org:acme']);
      const scope = (address: string) => scopes.find(entry => entry.address === address);
      expect(scope('user:dana')?.parentId).toBeNull();
      expect(scope('docs:acme:core')?.parentId).toBe(scope('team:acme:core')!.id);
      expect(scope('team:acme:core')?.parentId).toBe(scope('org:acme')!.id);
    } finally {
      await storage.close();
    }
  });
});
