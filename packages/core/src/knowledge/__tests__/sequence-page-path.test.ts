import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { KnowledgeStorage } from '../../storage/domains/knowledge';
import { InMemoryStore } from '../../storage/mock';
import { knowledgeMemoryScopes } from '../declarations';
import { Knowledge } from '../index';
import { agentRunContext } from './agent-run-context';

type Result = Record<string, any>;
const deploys = {
  description: 'One deploy per item.',
  types: { deploy: { label: 'Deploy' } },
};

describe('knowledge_page create with a path in name and a sequence', () => {
  let store: KnowledgeStorage;
  let knowledge: Knowledge;
  const sam = async (input: Record<string, unknown>): Promise<Result> =>
    (await knowledge.createTools().knowledge_page!.execute!(
      input as never,
      agentRunContext('sam', ['org:acme', 'resource:u-acme']) as never,
    )) as Result;
  const topLevel = async () => {
    const [scope] = await store.getScopesByAddress(['org:acme']);
    return scope ? (await store.listChildPages({ parentId: scope.id, read: 'all' })).pages : [];
  };

  beforeEach(async () => {
    const storage = new InMemoryStore();
    store = (await storage.getStore('knowledge'))!;
    knowledge = new Knowledge({ storage, scopes: knowledgeMemoryScopes(), tools: true, propertySchemas: { deploys } });
    (knowledge as any).logger = { warn() {}, debug() {}, info() {}, error() {} };
  });

  it('marks the leaf a sequence with its order and schema, and leaves the new parents plain pages', async () => {
    const made = await sam({
      op: 'write',
      scope: 'org:acme',
      name: 'a/b/c',
      sequence: { orderBy: 'position', itemSchema: 'deploys' },
    });
    expect(made.page.ref).toBe('org:acme#a/b/c');
    expect(await store.sequences!.getSequence({ pageId: made.page.id })).toMatchObject({
      orderBy: 'position',
      itemSchema: 'deploys',
    });
    const [scope] = await store.getScopesByAddress(['org:acme']);
    const a = await store.getPageByPath({ scopeId: scope!.id, path: ['a'], read: 'all' });
    const b = await store.getPageByPath({ scopeId: scope!.id, path: ['a', 'b'], read: 'all' });
    expect(b!.parentId).toBe(a!.id);
    expect(await store.sequences!.getSequence({ pageId: a!.id })).toBeNull();
    expect(await store.sequences!.getSequence({ pageId: b!.id })).toBeNull();
  });

  it('writes nothing, not even the parents, for an unknown or malformed itemSchema or an unknown orderBy', async () => {
    await expect(
      sam({ op: 'write', scope: 'org:acme', name: 'a/b/c', sequence: { orderBy: 'timeline', itemSchema: 'builds' } }),
    ).rejects.toThrow(/no property schema is named "builds"/);
    // The tool's input schema refuses these before execute runs.
    for (const [sequence, message] of [
      [{ orderBy: 'timeline', itemSchema: 'Not A Name' }, /sequence\.itemSchema: must match pattern/],
      [{ orderBy: 'alphabetical' }, /sequence\.orderBy: must be equal to one of the allowed values/],
    ] as const) {
      expect(await sam({ op: 'write', scope: 'org:acme', name: 'a/b/c', sequence })).toMatchObject({
        error: true,
        message: expect.stringMatching(message),
      });
    }
    expect(await topLevel()).toEqual([]);
  });

  it('writes nothing, not even the parents, on a store without transactions', async () => {
    const capabilities = store.getCapabilities();
    vi.spyOn(store, 'getCapabilities').mockReturnValue({ ...capabilities, supportsTransactions: false });
    await expect(
      sam({ op: 'write', scope: 'org:acme', name: 'a/b/c', sequence: { orderBy: 'timeline' } }),
    ).rejects.toThrow(/sequences/);
    vi.restoreAllMocks();
    expect(await topLevel()).toEqual([]);
  });

  it('writes nothing, not even the parents, when marking the leaf fails', async () => {
    vi.spyOn(store.sequences!, 'markSequence').mockRejectedValue(new Error('store refused the mark'));
    await expect(
      sam({ op: 'write', scope: 'org:acme', name: 'a/b/c', sequence: { orderBy: 'timeline' } }),
    ).rejects.toThrow('store refused the mark');
    vi.restoreAllMocks();
    expect(await topLevel()).toEqual([]);
  });
});
