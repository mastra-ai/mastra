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

  it("places a template child write by walking up to its scope, then to that scope's bound parent", async () => {
    const storage = new LibSQLStore({ id: 'host-placement-child', url: ':memory:' });
    try {
      const knowledge = new Knowledge({
        storage,
        scopes: {
          'org:$orgId': { access: [{ principal: 'self', role: 'owner' }] },
          'docs:$orgId': {
            belongsTo: 'org:$orgId',
            access: [{ principal: 'org:$orgId', role: 'viewer' }],
            children: [{ name: 'internal' }],
          },
        },
      });
      await knowledge.upsertPage({ scope: 'docs:acme/internal', path: 'guide', name: 'Guide' });
      const store = await knowledge.getStorage();
      const scopes = await store.getScopesByAddress(['docs:acme/internal', 'docs:acme', 'org:acme']);
      const byAddress = new Map(scopes.map(scope => [scope.address, scope]));
      expect(byAddress.get('org:acme')).toBeDefined();
      expect(byAddress.get('docs:acme')?.parentId).toBe(byAddress.get('org:acme')!.id);
      expect(byAddress.get('docs:acme/internal')?.parentId).toBe(byAddress.get('docs:acme')!.id);
    } finally {
      await storage.close();
    }
  });

  it.each(['upsert', 'move', 'stamp'] as const)(
    'lets a host %s reach a scope whose none rule names its bound parent, and still places it there',
    async operation => {
      const storage = new LibSQLStore({ id: 'host-placement-none', url: ':memory:' });
      try {
        const knowledge = new Knowledge({
          storage,
          scopes: {
            'org:$orgId': { access: [{ principal: 'self', role: 'owner' }] },
            'docs:$orgId': {
              belongsTo: 'org:$orgId',
              access: [
                { principal: 'self', role: 'owner' },
                { principal: 'org:$orgId', role: 'none' },
              ],
            },
          },
        });
        if (operation === 'upsert') {
          const result = await knowledge.upsertPage({ scope: 'docs:acme', path: 'guide', name: 'Guide' });
          expect(result.status).toBe('created');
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

  it('leaves a scope unplaced when its belongsTo parent needs a parameter the address lacks', async () => {
    const storage = new LibSQLStore({ id: 'host-placement-unbound', url: ':memory:' });
    try {
      const knowledge = new Knowledge({
        storage,
        scopes: {
          'org:$orgId': { access: [{ principal: 'self', role: 'owner' }] },
          'team:$teamId': { belongsTo: 'org:$orgId', access: [{ principal: 'self', role: 'owner' }] },
        },
      });
      await knowledge.upsertPage({ scope: 'team:eng', path: 'guide', name: 'Guide' });
      const store = await knowledge.getStorage();
      const [team] = await store.getScopesByAddress(['team:eng']);
      expect(team?.parentId ?? null).toBeNull();
    } finally {
      await storage.close();
    }
  });

  it('places a scope under a chain of bound belongsTo parents', async () => {
    const storage = new LibSQLStore({ id: 'host-placement-chain', url: ':memory:' });
    try {
      const knowledge = new Knowledge({
        storage,
        scopes: {
          'org:$orgId': { access: [{ principal: 'self', role: 'owner' }] },
          'team:$orgId:$teamId': { belongsTo: 'org:$orgId', access: [{ principal: 'self', role: 'owner' }] },
          'docs:$orgId:$teamId': { belongsTo: 'team:$orgId:$teamId', access: [{ principal: 'self', role: 'owner' }] },
        },
      });
      await knowledge.upsertPage({ scope: 'docs:acme:core', path: 'guide', name: 'Guide' });
      const store = await knowledge.getStorage();
      const scopes = await store.getScopesByAddress(['docs:acme:core', 'team:acme:core', 'org:acme']);
      const scope = (address: string) => scopes.find(entry => entry.address === address);
      expect(scope('docs:acme:core')?.parentId).toBe(scope('team:acme:core')!.id);
      expect(scope('team:acme:core')?.parentId).toBe(scope('org:acme')!.id);
    } finally {
      await storage.close();
    }
  });
});
