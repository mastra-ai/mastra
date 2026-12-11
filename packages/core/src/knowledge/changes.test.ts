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
});
