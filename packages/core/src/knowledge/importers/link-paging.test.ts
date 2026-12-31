import { describe, expect, it, vi } from 'vitest';
import { InMemoryStore } from '../../storage';
import { Knowledge, createKnowledgeImporterHost } from '../index';
import { syncKnowledgePageBodyLinks } from '../links';
import { KnowledgeImporter } from './define';
import type { KnowledgeImporterContext } from './define';
import { knowledgeImporterFlushDigest } from './host';
import type { KnowledgeImporterOp } from './types';

/**
 * A flush whose writes change what more pages link to than one batched repair rewrites: it rewrites
 * them in chunks up to the flush's share, and later flushes' settle slices rewrite the rest.
 */
describe('importer link repair past one flush', () => {
  it('rewrites linkers in chunks, leaves the rest to the next settle slices, and never falls back', async () => {
    const knowledge = new Knowledge({
      storage: new InMemoryStore(),
      scopes: { 'docs:$orgId': {} },
      importers: [
        new (class extends KnowledgeImporter({ id: 'notes', label: 'Notes' }) {
          async import(_: KnowledgeImporterContext<Record<string, never>, never>) {}
        })({ id: 'b1', target: 'docs:acme#notion' }),
      ],
    });
    const host = knowledge.importers!.host;
    const start = async () => {
      const started = await host.startRun('b1');
      if (started.status !== 'started') throw new Error('not started');
      let seq = started.lastSeq;
      const flush = async (ops: KnowledgeImporterOp[]) =>
        host.flush({
          runId: started.runId,
          generation: started.generation,
          seq: ++seq,
          digest: await knowledgeImporterFlushDigest({ ops }),
          ops,
        });
      const finish = () =>
        host.finishRun({
          runId: started.runId,
          generation: started.generation,
          outcome: 'succeeded',
          backlog: false,
          lastSeq: seq,
        });
      return { flush, finish };
    };
    const first = await start();
    const flush = first.flush;
    const home = (title: string): KnowledgeImporterOp => ({
      op: 'upsert',
      item: { sourceId: 'home', title, body: 'home' },
    });
    await flush([home('Home')]);

    // People's pages that link to the imported "Home" by name: more than one flush rewrites.
    const storage = await knowledge.getStorage();
    const [scope] = await storage.getScopesByAddress(['docs:acme']);
    const imported = await storage.getPageByPath({ scopeId: scope!.id, path: ['notion', 'home'], read: 'all' });
    // One flush rewrites 1,000 linking pages; 50 are left.
    const total = 1_050;
    const linkers: string[] = [];
    for (let i = 0; i < total; i++) {
      const page = await storage.createPage({
        parentId: scope!.id,
        key: `h${String(i).padStart(4, '0')}`,
        name: `Human ${i}`,
        body: 'See [[Home]].',
        provenance: { author: 'user:alex' },
      });
      await syncKnowledgePageBodyLinks(storage, page);
      linkers.push(page.id);
    }
    const stillHome = async () => {
      let n = 0;
      for (let i = 0; i < linkers.length; i += 500) {
        const links = await storage.listPageLinks({
          pageIds: linkers.slice(i, i + 500),
          read: 'all',
          direction: 'out',
        });
        n += links.filter(link => link.toPageId === imported!.id).length;
      }
      return n;
    };
    expect(await stillHome()).toBe(total);

    // Renamed: every "Home" link stops resolving.
    const renamed = await flush([home('House')]);
    expect(renamed).toMatchObject({ updated: 1, refused: [], pending: true, linksPending: 50 });
    expect(renamed).not.toHaveProperty('fallback');
    expect(await stillHome()).toBe(50);

    // The run ends there, so it chains, and the chained run's settle slice rewrites the rest.
    expect(await first.finish()).toMatchObject({ chain: true });
    const second = await start();
    const settled = await second.flush([]);
    expect(settled).toMatchObject({ pending: false });
    expect(settled).not.toHaveProperty('fallback');
    expect(settled).not.toHaveProperty('linksPending');
    expect(await stillHome()).toBe(0);
    expect(await second.finish()).toMatchObject({ chain: false });
  });

  it('counts the linkers a late parent move leaves waiting, and chains a run that clears them', async () => {
    const knowledge = new Knowledge({
      storage: new InMemoryStore(),
      scopes: { 'docs:$orgId': {} },
      importers: [
        new (class extends KnowledgeImporter({ id: 'notes', label: 'Notes' }) {
          async import(_: KnowledgeImporterContext<Record<string, never>, never>) {}
        })({ id: 'b1', target: 'docs:acme#notion' }),
      ],
    });
    const host = knowledge.importers!.host;
    const start = async () => {
      const started = await host.startRun('b1');
      if (started.status !== 'started') throw new Error('not started');
      let seq = started.lastSeq;
      const flush = async (ops: KnowledgeImporterOp[]) =>
        host.flush({
          runId: started.runId,
          generation: started.generation,
          seq: ++seq,
          digest: await knowledgeImporterFlushDigest({ ops }),
          ops,
        });
      const finish = () =>
        host.finishRun({
          runId: started.runId,
          generation: started.generation,
          outcome: 'succeeded',
          backlog: false,
          lastSeq: seq,
        });
      return { flush, finish };
    };
    const first = await start();
    // The child arrives before its parent, so it waits at the top of the target.
    await first.flush([{ op: 'upsert', item: { sourceId: 'child', title: 'Child', body: 'child', parent: 'parent' } }]);
    const storage = await knowledge.getStorage();
    const [scope] = await storage.getScopesByAddress(['docs:acme']);
    const child = await storage.getPageByPath({ scopeId: scope!.id, path: ['notion', 'child'], read: 'all' });
    // People's pages that link to it by path: more than one flush rewrites once it moves.
    const total = 1_050;
    const linkers: string[] = [];
    for (let i = 0; i < total; i++) {
      const page = await storage.createPage({
        parentId: scope!.id,
        key: `h${String(i).padStart(4, '0')}`,
        name: `Human ${i}`,
        body: 'See [[docs:acme#notion/child]].',
        provenance: { author: 'user:alex' },
      });
      await syncKnowledgePageBodyLinks(storage, page);
      linkers.push(page.id);
    }
    const stillChild = async () => {
      let n = 0;
      for (let i = 0; i < linkers.length; i += 500) {
        const links = await storage.listPageLinks({
          pageIds: linkers.slice(i, i + 500),
          read: 'all',
          direction: 'out',
        });
        n += links.filter(link => link.toPageId === child!.id).length;
      }
      return n;
    };
    expect(await stillChild()).toBe(total);

    // The parent arrives; this flush's settle slice moves the child under it, so its path changes.
    const moved = await first.flush([{ op: 'upsert', item: { sourceId: 'parent', title: 'Parent', body: 'parent' } }]);
    expect(moved).toMatchObject({ moved: 1, pending: true, linksPending: 50 });
    expect(moved).not.toHaveProperty('fallback');
    expect(await stillChild()).toBe(50);

    expect(await first.finish()).toMatchObject({ chain: true });
    const second = await start();
    const settled = await second.flush([]);
    expect(settled).toMatchObject({ pending: false });
    expect(settled).not.toHaveProperty('linksPending');
    expect(await stillChild()).toBe(0);
    expect(await second.finish()).toMatchObject({ chain: false });
  });

  /** "Home" imported, then renamed after `linkers` people's pages link it by name: all past 1,000 left waiting. */
  async function renamedWithLinkers(options: { settleBudgetMs?: number } = {}, linkers = 1_050) {
    const knowledge = new Knowledge({ storage: new InMemoryStore(), scopes: { 'docs:$orgId': {} } });
    const host = createKnowledgeImporterHost(knowledge, {
      bindings: [{ id: 'b1', importer: 'notes', target: 'docs:acme#notion', settings: {}, credentials: {} }],
      ...options,
    });
    const start = async () => {
      const started = await host.startRun('b1');
      if (started.status !== 'started') throw new Error('not started');
      let seq = started.lastSeq;
      const flush = async (ops: KnowledgeImporterOp[]) =>
        host.flush({
          runId: started.runId,
          generation: started.generation,
          seq: ++seq,
          digest: await knowledgeImporterFlushDigest({ ops }),
          ops,
        });
      const finish = () =>
        host.finishRun({
          runId: started.runId,
          generation: started.generation,
          outcome: 'succeeded',
          backlog: false,
          lastSeq: seq,
        });
      return { flush, finish };
    };
    const home = (title: string): KnowledgeImporterOp => ({
      op: 'upsert',
      item: { sourceId: 'home', title, body: 'home' },
    });
    const first = await start();
    await first.flush([home('Home')]);
    const storage = await knowledge.getStorage();
    const [scope] = await storage.getScopesByAddress(['docs:acme']);
    const imported = await storage.getPageByPath({ scopeId: scope!.id, path: ['notion', 'home'], read: 'all' });
    for (let i = 0; i < linkers; i++) {
      const page = await storage.createPage({
        parentId: scope!.id,
        key: `h${String(i).padStart(4, '0')}`,
        name: `Human ${i}`,
        body: 'See [[Home]].',
        provenance: { author: 'user:alex' },
      });
      await syncKnowledgePageBodyLinks(storage, page);
    }
    // Pages whose link rows still point at the imported page.
    const stillHome = async () => (await storage.listPageBodyLinkSources({ toPageIds: [imported!.id] })).length;
    expect(await first.flush([home('House')])).toMatchObject({ pending: true, linksPending: linkers - 1_000 });
    expect(await stillHome()).toBe(linkers - 1_000);
    return { storage, start, first, stillHome, home };
  }

  it('does not chain for linking pages left waiting when settling has no time to re-resolve them', async () => {
    const { start, first, stillHome } = await renamedWithLinkers({ settleBudgetMs: 0 });
    expect(await first.finish()).toMatchObject({ chain: false });
    // A run started anyway re-resolves none of them, and doesn't chain either.
    const second = await start();
    expect(await second.flush([])).toMatchObject({ pending: true, linksPending: 50 });
    expect(await stillHome()).toBe(50);
    expect(await second.finish()).toMatchObject({ chain: false });
  });

  it('clears the links of a waiting linking page that was deleted before its turn', async () => {
    const { storage, start, first, stillHome } = await renamedWithLinkers();
    const binding = await storage.importers!.getState('b1');
    const [waiting] = JSON.parse(binding['mastra:links:pending']!) as string[];
    const page = (await storage.getPages({ ids: [waiting!], read: 'all' }))[0]!;
    await storage.deletePage({ id: page.id, expectedVersion: page.version, deletedBy: 'user:alex' });
    expect(await first.finish()).toMatchObject({ chain: true });
    const second = await start();
    expect(await second.flush([])).toMatchObject({ pending: false });
    expect(await stillHome()).toBe(0);
  });

  it('stops chaining for linking pages when a run had no settle time left to re-resolve any', async () => {
    const { start, first, stillHome } = await renamedWithLinkers({ settleBudgetMs: 1 });
    // The rename's flush re-resolved 1,000 and left 50: progress, so the run chains.
    expect(await first.finish()).toMatchObject({ chain: true });
    // The chained run's settle window is gone before its slice starts.
    const second = await start();
    const realNow = Date.now.bind(Date);
    let calls = 0;
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => realNow() + 10 * calls++);
    const settled = await second.flush([]);
    clock.mockRestore();
    expect(settled).toMatchObject({ pending: true, linksPending: 50 });
    expect(await stillHome()).toBe(50);
    expect(await second.finish()).toMatchObject({ chain: false });
  });

  it('re-resolves waiting linking pages on an empty flush after the binding lost its folder', async () => {
    const { storage, start, first, stillHome } = await renamedWithLinkers();
    expect(await first.finish()).toMatchObject({ chain: true });
    const [scope] = await storage.getScopesByAddress(['docs:acme']);
    for (const path of [['notion', 'home'], ['notion']]) {
      const page = (await storage.getPageByPath({ scopeId: scope!.id, path, read: 'all' }))!;
      await storage.deletePage({ id: page.id, expectedVersion: page.version, deletedBy: 'user:alex' });
    }
    // As a flush that found the folder gone leaves it: the binding has no folder until one writes.
    const binding = (await storage.importers!.getBinding('b1'))!;
    await storage.importers!.setBindingAnchor({ bindingId: 'b1', expected: binding.anchorPageId!, pageId: null });
    const second = await start();
    const settled = await second.flush([]);
    expect(settled).toMatchObject({ pending: false });
    expect(settled).not.toHaveProperty('linksPending');
    expect(await stillHome()).toBe(0);
    expect(await second.finish()).toMatchObject({ chain: false });
  });

  it('chains a run whose writes re-resolved linking pages even when as many are left waiting as before', async () => {
    const { start, first, stillHome, home } = await renamedWithLinkers();
    expect(await first.finish()).toMatchObject({ chain: true });
    // Renamed back before they drained: its writes re-resolve the 1,000 linkers it lost, and the
    // 50 queued ones still wait, as many as before.
    const second = await start();
    expect(await second.flush([home('Home')])).toMatchObject({ pending: true, linksPending: 50 });
    expect(await stillHome()).toBe(1_050);
    expect(await second.finish()).toMatchObject({ chain: true });
    const third = await start();
    expect(await third.flush([])).toMatchObject({ pending: false });
    expect(await stillHome()).toBe(1_050);
    expect(await third.finish()).toMatchObject({ chain: false });
  });

  it('starts no new batch of waiting linking pages once the settle slice is out of time', async () => {
    const { storage, start, first, stillHome } = await renamedWithLinkers({}, 1_250);
    expect(await first.finish()).toMatchObject({ chain: true });
    const second = await start();
    // The settle window runs out while the slice reads its first batch of 100 waiting pages.
    const realNow = Date.now.bind(Date);
    let late = false;
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => realNow() + (late ? 11_000 : 0));
    const getPages = storage.getPages.bind(storage);
    const reads = vi.spyOn(storage, 'getPages').mockImplementation(async input => {
      const pages = await getPages(input);
      if (input.ids.length === 100) late = true;
      return pages;
    });
    const settled = await second.flush([]);
    clock.mockRestore();
    reads.mockRestore();
    expect(settled).toMatchObject({ pending: true, linksPending: 150 });
    expect(await stillHome()).toBe(150);
  });

  it('starts no new batch of waiting linking pages once the settle slice runs out of time re-resolving one', async () => {
    const { storage, start, first, stillHome } = await renamedWithLinkers({}, 1_250);
    expect(await first.finish()).toMatchObject({ chain: true });
    const second = await start();
    // The settle window runs out while the slice rewrites the links of its first batch.
    const realNow = Date.now.bind(Date);
    let late = false;
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => realNow() + (late ? 11_000 : 0));
    const applyPageWrites = storage.applyPageWrites!.bind(storage);
    const writes = vi.spyOn(storage, 'applyPageWrites').mockImplementation(async input => {
      const result = await applyPageWrites(input);
      if (input.writes.some(write => write.op === 'replace-links')) late = true;
      return result;
    });
    const settled = await second.flush([]);
    clock.mockRestore();
    writes.mockRestore();
    expect(settled).toMatchObject({ pending: true, linksPending: 150 });
    expect(await stillHome()).toBe(150);
  });
});
