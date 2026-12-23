import { describe, expect, it } from 'vitest';

import { InMemoryDB } from '../storage/domains/inmemory-db';
import { InMemoryKnowledgeStorage } from '../storage/domains/knowledge/inmemory';
import { knowledgePositionBetween } from '../storage/domains/knowledge/pages';
import { emitKnowledgeChanges } from './changes';

const provenance = { author: 'user:alex' };

describe('emitKnowledgeChanges', () => {
  it('passes inherited members of the store and its sequences through unwrapped', async () => {
    const storage = new InMemoryKnowledgeStorage({ db: new InMemoryDB() });
    const watched = emitKnowledgeChanges(
      storage,
      () => {},
      () => true,
      () => {},
    );
    expect(typeof watched.toString()).toBe('string');
    expect(typeof watched.sequences!.toString()).toBe('string');
  });
  it('reports every change of a committed batch when one report throws', async () => {
    const storage = new InMemoryKnowledgeStorage({ db: new InMemoryDB() });
    const { scope } = await storage.materializeScope({
      address: 'org:acme',
      declaration: 'org:$orgId',
      name: 'Acme',
      parentId: null,
      provenance,
    });
    const reported: string[] = [];
    const errors: unknown[] = [];
    const watched = emitKnowledgeChanges(
      storage,
      change => {
        if (change.kind === 'page') reported.push(change.pageId);
        if (reported.length === 1) throw new Error('listener failed');
      },
      () => true,
      error => void errors.push(error),
    );
    const a = knowledgePositionBetween();
    const create = (id: string, position: string) =>
      ({
        op: 'create',
        id,
        scopeId: scope.id,
        parentId: scope.id,
        key: id,
        name: id,
        position,
        depth: 1,
        provenance,
      }) as const;
    await watched.applyPageWrites!({ writes: [create('p1', a), create('p2', knowledgePositionBetween(a))] });
    expect(reported).toEqual(['p1', 'p2']);
    expect(errors).toHaveLength(1);
  });

  it('reports sequence page creation and item writes once each, in or out of a transaction', async () => {
    const storage = new InMemoryKnowledgeStorage({ db: new InMemoryDB() });
    const { scope } = await storage.materializeScope({
      address: 'org:acme',
      declaration: 'org:$orgId',
      name: 'Acme',
      parentId: null,
      provenance,
    });
    const changes: unknown[] = [];
    const watched = emitKnowledgeChanges(
      storage,
      change => void changes.push(change),
      () => true,
      error => {
        throw error;
      },
    );
    const log = await watched.createSequencePage({
      page: { parentId: scope.id, key: 'log', name: 'Log', provenance },
      sequence: { orderBy: 'timeline' },
    });
    expect(changes).toEqual([{ kind: 'page', op: 'create', pageId: log.id, scopeId: scope.id }]);

    const upsert = (body: string) => ({
      pageId: log.id,
      read: 'all' as const,
      expect: { scopeId: scope.id },
      write: {
        op: 'upsert' as const,
        items: [
          {
            externalId: 'a',
            occurredAt: new Date('2025-11-15T09:30:00Z'),
            body,
            writtenBy: 'agent:sam',
            resolvedSchema: null,
          },
        ],
      },
    });
    changes.length = 0;
    const created = await watched.writeSequenceItems(upsert('first'));
    const itemId = created.results[0]!.item!.id;
    await watched.transaction(tx => tx.writeSequenceItems(upsert('second')));
    await watched.writeSequenceItems({
      pageId: log.id,
      read: 'all',
      expect: { scopeId: scope.id },
      write: { op: 'remove', items: [{ externalId: 'a', writtenBy: 'agent:sam' }] },
    });
    expect(changes).toEqual([
      { kind: 'item', op: 'create', pageId: log.id, itemId },
      { kind: 'item', op: 'update', pageId: log.id, itemId },
      { kind: 'item', op: 'remove', pageId: log.id, itemId },
    ]);
  });
});
