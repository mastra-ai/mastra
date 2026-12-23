import { afterEach, describe, expect, it, vi } from 'vitest';
import { InMemoryStore } from '../../storage';
import { Knowledge } from '../index';
import { KnowledgeImporter } from './define';
import type { KnowledgeImporterContext } from './define';
import * as overlay from './overlay';
import type { KnowledgeImporterOp } from './types';

/**
 * A gather that read its rows once stands only for pages written in place (by-path speed plan, F2b):
 * a decide pass on such rows that goes to create a page asks for one more pass that reads again.
 */

const gathers: { reread: boolean | undefined; readOnce: boolean }[] = [];
let forceReadOnce = false;
vi.mock('./overlay', async original => {
  const real = await original<typeof overlay>();
  return {
    ...real,
    gatherImportRows: async (input: Parameters<typeof real.gatherImportRows>[0]) => {
      const rows = await real.gatherImportRows(input);
      // Stands in for a PG lock that found every page as read, on a plan that would write in place.
      if (rows && forceReadOnce && !input.reread) rows.readOnce = true;
      gathers.push({ reread: input.reread, readOnce: !!rows?.readOnce });
      return rows;
    },
  };
});

const upsert = (sourceId: string): KnowledgeImporterOp => ({
  op: 'upsert',
  item: { sourceId, title: sourceId.toUpperCase(), body: `body of ${sourceId}` },
});

function setup() {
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
  const run = (next: KnowledgeImporterOp[]) => {
    ops = next;
    return knowledge.importers!.run('b1');
  };
  return { knowledge, run };
}

describe('rows read once', () => {
  afterEach(() => {
    forceReadOnce = false;
    gathers.length = 0;
    vi.restoreAllMocks();
  });

  it('refuse a create in the working copy', async () => {
    const rows = overlay.emptyImportOverlayRows();
    const scope = {
      id: 's',
      scopeId: 's',
      isScope: true,
      name: 's',
      body: '',
      position: 'a0',
      version: 1,
    } as unknown as NonNullable<ReturnType<typeof rows.pages.get>>;
    rows.pages.set('s', scope);
    rows.readOnce = true;
    const working = new overlay.ImportOverlay(rows);
    await expect(
      working.storage.createPage({ parentId: 's', key: 'k', name: 'K', body: '', provenance: { author: 'host' } }),
    ).rejects.toBeInstanceOf(overlay.KnowledgeImportRereadRequiredError);
  });

  it('come only from plans that write in place, on a store whose lock reports versions', async () => {
    const { knowledge, run } = setup();
    expect(await run([upsert('a')])).toMatchObject({ outcome: 'succeeded', counts: { created: 1 } });
    // Stand in for PG: transactions overlap, and the lock returns each row's version.
    const storage = await knowledge.getStorage();
    const proto = Object.getPrototypeOf(storage);
    const capabilities = storage.getCapabilities();
    vi.spyOn(proto, 'getCapabilities').mockReturnValue({ ...capabilities, serializedWriteTransactions: false });
    vi.spyOn(proto, 'lockPages').mockImplementation(async (...args: unknown[]) => {
      const pages = await Promise.all((args[0] as string[]).map(id => storage.getPage({ id, read: 'all' })));
      return pages.filter(page => !!page).map(page => ({ id: page!.id, version: page!.version }));
    });
    gathers.length = 0;
    expect(await run([upsert('a')])).toMatchObject({ counts: { unchanged: 1, refused: 0 } });
    expect(gathers).toEqual([{ reread: false, readOnce: true }]);
    gathers.length = 0;
    // A create plans no write in place: its one pass reads again under the lock.
    expect(await run([upsert('a'), upsert('b')])).toMatchObject({ counts: { created: 1, refused: 0 } });
    expect(gathers).toEqual([{ reread: false, readOnce: false }]);
  });

  it('make the flush read again under the lock when a pass goes to create, and land it batched', async () => {
    const { knowledge, run } = setup();
    expect(await run([upsert('a')])).toMatchObject({ outcome: 'succeeded', counts: { created: 1 } });
    gathers.length = 0;
    forceReadOnce = true;
    const storage = await knowledge.getStorage();
    const writes = vi.spyOn(Object.getPrototypeOf(storage), 'applyPageWrites');
    const receipt = await run([upsert('a'), upsert('b')]);
    expect(receipt).toMatchObject({ outcome: 'succeeded', counts: { created: 1, unchanged: 1, refused: 0 } });
    expect(receipt).not.toHaveProperty('counts.fallbacks');
    expect(writes).toHaveBeenCalled();
    // The save's first pass read once and went to create; the next reads again, and every later one.
    expect(gathers.slice(0, 2)).toEqual([
      { reread: false, readOnce: true },
      { reread: true, readOnce: false },
    ]);
  });
});
