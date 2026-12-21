import { describe, expect, it, vi } from 'vitest';
import { InMemoryStore } from '../../storage';
import { Knowledge } from '../index';
import { KnowledgeImporter } from './define';
import type { KnowledgeImporterContext } from './define';
import type { KnowledgeImporterOp } from './types';

describe('path depth below a moved anchor', () => {
  it('refuses only the item too deep under the anchor a person moved further down', async () => {
    let ops: KnowledgeImporterOp[] = [];
    const knowledge = new Knowledge({
      storage: new InMemoryStore(),
      scopes: { 'docs:$orgId': {} },
      importers: [
        new (class extends KnowledgeImporter({ id: 'notes', label: 'Notes' }) {
          async import(ctx: KnowledgeImporterContext<Record<string, never>, never>) {
            for (const op of ops) if (op.op === 'upsert') await ctx.items.upsert(op.item);
          }
        })({ id: 'b1', target: 'docs:acme#notion' }),
      ],
    });
    const at = (sourceId: string, path: string[]): KnowledgeImporterOp => ({
      op: 'upsert',
      item: { sourceId, path, title: sourceId, body: `body of ${sourceId}` },
    });
    const run = (next: KnowledgeImporterOp[]) => {
      ops = next;
      return knowledge.importers!.run('b1');
    };
    const storage = await knowledge.getStorage();
    vi.spyOn(storage, 'knowledgeLimits', 'get').mockReturnValue(undefined);
    expect(await run([at('a', ['a'])])).toMatchObject({ outcome: 'succeeded' });
    const [scope] = await storage.getScopesByAddress(['docs:acme']);
    const anchor = (await storage.getPageByPath({ scopeId: scope!.id, path: ['notion'], read: 'all' }))!;

    // Nine segments fit under the anchor at depth 1 (1 + 9 = 10), and the configured target is the same.
    const nine = ['s1', 's2', 's3', 's4', 's5', 's6', 's7', 's8', 's9'];
    // A person moves the anchor five levels down: the same nine no longer fit (6 + 9), and the store
    // refuses the item alone.
    let parent = scope!.id;
    for (const key of ['p1', 'p2', 'p3', 'p4', 'p5']) {
      parent = (
        await storage.createPage({
          scopeId: scope!.id,
          parentId: parent,
          key,
          name: key,
          provenance: { author: 'person' },
        })
      ).id;
    }
    await storage.movePage({
      id: anchor.id,
      expectedVersion: anchor.version,
      parentId: parent,
      provenance: { author: 'person' },
    });
    const deeper = await run([at('a', ['a']), at('deep', nine), at('b', ['b'])]);
    expect(deeper).toMatchObject({ outcome: 'succeeded' });
    expect(deeper.counts).toMatchObject({ created: 1, refused: 1 });
    expect(
      await storage.getPageByPath({
        scopeId: scope!.id,
        path: ['p1', 'p2', 'p3', 'p4', 'p5', 'notion', 'b'],
        read: 'all',
      }),
    ).not.toBeNull();
  });

  it('places an item that fits under the anchor a person moved nearer the scope', async () => {
    let ops: KnowledgeImporterOp[] = [];
    const knowledge = new Knowledge({
      storage: new InMemoryStore(),
      scopes: { 'docs:$orgId': {} },
      importers: [
        new (class extends KnowledgeImporter({ id: 'notes', label: 'Notes' }) {
          async import(ctx: KnowledgeImporterContext<Record<string, never>, never>) {
            for (const op of ops) if (op.op === 'upsert') await ctx.items.upsert(op.item);
          }
        })({ id: 'b1', target: 'docs:acme#a/b/c' }),
      ],
    });
    const at = (sourceId: string, path: string[]): KnowledgeImporterOp => ({
      op: 'upsert',
      item: { sourceId, path, title: sourceId, body: `body of ${sourceId}` },
    });
    const run = (next: KnowledgeImporterOp[]) => {
      ops = next;
      return knowledge.importers!.run('b1');
    };
    const storage = await knowledge.getStorage();
    vi.spyOn(storage, 'knowledgeLimits', 'get').mockReturnValue(undefined);
    expect(await run([at('x', ['x'])])).toMatchObject({ outcome: 'succeeded' });
    const [scope] = await storage.getScopesByAddress(['docs:acme']);
    const anchor = (await storage.getPageByPath({ scopeId: scope!.id, path: ['a', 'b', 'c'], read: 'all' }))!;
    // Eight segments under the configured target would sit at 3 + 8 = 11; under the anchor moved to
    // the scope's top level they sit at 1 + 8 = 9.
    const eight = ['s1', 's2', 's3', 's4', 's5', 's6', 's7', 's8'];
    expect((await run([at('x', ['x']), at('deep', eight)])).counts).toMatchObject({ refused: 1 });
    await storage.movePage({
      id: anchor.id,
      expectedVersion: anchor.version,
      parentId: scope!.id,
      provenance: { author: 'person' },
    });
    const receipt = await run([at('x', ['x']), at('deep', eight)]);
    expect(receipt).toMatchObject({ outcome: 'succeeded' });
    expect(receipt.counts).toMatchObject({ refused: 0 });
    const leaf = await storage.getPageByPath({ scopeId: scope!.id, path: ['c', ...eight], read: 'all' });
    expect(leaf?.name).toBe('deep');
  });
});
