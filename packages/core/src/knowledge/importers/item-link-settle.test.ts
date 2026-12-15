import { describe, expect, it, vi } from 'vitest';
import { InMemoryStore } from '../../storage';
import { Knowledge } from '../index';
import { knowledgeItemBodyLinks, repairKnowledgeItemLinks } from '../links';
import { KnowledgeImporter } from './define';
import type { KnowledgeImporterContext } from './define';
import { knowledgeImporterFlushDigest } from './host';
import { KNOWLEDGE_IMPORT_ITEM_LINKS_PENDING_KEY } from './sink';
import type { KnowledgeImporterOp } from './types';

/**
 * Timeline items whose text links a page an import creates or renames: the flush's batched repair
 * leaves them to its settle slice, which re-resolves them before the flush returns.
 */
describe('importer settle re-resolves timeline item links', () => {
  it('resolves an item [[link]] to a page a flush creates, and unresolves it when the page is renamed', async () => {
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
    let started = await host.startRun('b1');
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
    const rota = (title: string): KnowledgeImporterOp => ({
      op: 'upsert',
      item: { sourceId: 'rota', title, body: 'who is on call' },
    });
    // The first flush makes the binding's folder, so the scope exists.
    await flush([{ op: 'upsert', item: { sourceId: 'home', title: 'Home', body: 'home' } }]);

    const storage = await knowledge.getStorage();
    const [scope] = await storage.getScopesByAddress(['docs:acme']);
    const timeline = await storage.createPage({
      parentId: scope!.id,
      key: 'general',
      name: '#general',
      provenance: { author: 'user:alex' },
    });
    await storage.sequences!.markSequence({ pageId: timeline.id });
    const [bodyLinks] = await knowledgeItemBodyLinks(storage, timeline, ['ask [[Rota]]']);
    await storage.sequences!.upsertItems({
      sequenceId: timeline.id,
      items: [
        {
          externalId: 'm1',
          occurredAt: new Date(Date.UTC(2026, 0, 1)),
          body: 'ask [[Rota]]',
          writtenBy: 'user:alex',
          resolvedSchema: null,
          bodyLinks,
        },
      ],
    });
    const linksTo = async (pageId: string) =>
      (await storage.listPageLinks({ pageIds: [pageId], read: 'all', direction: 'in' })).map(link => link.fromPageId);
    const importers = (await knowledge.getStorage()).importers!;
    const pending = async () => (await importers.getState('b1'))[KNOWLEDGE_IMPORT_ITEM_LINKS_PENDING_KEY] ?? '';

    // The flush's repair doesn't look items up; its settle slice does, once.
    const listed = vi.spyOn(storage.sequences!, 'listItemLinkSources');
    const created = await flush([rota('Rota')]);
    expect(created).toMatchObject({ created: 1, refused: [], pending: false });
    expect(created).not.toHaveProperty('fallback');
    expect(listed).toHaveBeenCalledTimes(1);
    const page = await storage.getPageByPath({ scopeId: scope!.id, path: ['notion', 'rota'], read: 'all' });
    expect(await linksTo(page!.id)).toEqual([timeline.id]);
    expect(await pending()).toBe('');

    // An ambiguous old name must resolve to the remaining page after the importer renames its page.
    const other = (await knowledge.upsertPage({ scope: 'docs:acme', path: 'other', name: 'Rota' })).page;
    expect(await linksTo(page!.id)).toEqual([]);
    expect(await linksTo(other.id)).toEqual([]);
    const renamed = await flush([rota('Roster')]);
    expect(renamed).toMatchObject({ updated: 1, refused: [], pending: false });
    expect(renamed).not.toHaveProperty('fallback');
    expect(await linksTo(page!.id)).toEqual([]);
    expect(await linksTo(other.id)).toEqual([timeline.id]);
    expect(await pending()).toBe('');
  });

  it('keeps page and item links labeled with "|" on their target when a flush sends the whole text as a title', async () => {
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
    await flush([{ op: 'upsert', item: { sourceId: 'home', title: 'Home', body: 'home' } }]);

    const storage = await knowledge.getStorage();
    const [scope] = await storage.getScopesByAddress(['docs:acme']);
    // While no page is named "Rota|On call", the link reads "On call" as its label and resolves to Rota.
    const rota = (await knowledge.upsertPage({ scope: 'docs:acme', path: 'rota', name: 'Rota' })).page;
    const hub = (
      await knowledge.upsertPage({ scope: 'docs:acme', path: 'hub', name: 'Hub', body: 'see [[Rota|On call]]' })
    ).page;
    const timeline = await storage.createPage({
      parentId: scope!.id,
      key: 'general',
      name: '#general',
      provenance: { author: 'user:alex' },
    });
    await storage.sequences!.markSequence({ pageId: timeline.id });
    const [bodyLinks] = await knowledgeItemBodyLinks(storage, timeline, ['ask [[Rota|On call]]']);
    await storage.sequences!.upsertItems({
      sequenceId: timeline.id,
      items: [
        {
          externalId: 'm1',
          occurredAt: new Date(Date.UTC(2026, 0, 1)),
          body: 'ask [[Rota|On call]]',
          writtenBy: 'user:alex',
          resolvedSchema: null,
          bodyLinks,
        },
      ],
    });
    const linksTo = async (pageId: string) =>
      (await storage.listPageLinks({ pageIds: [pageId], read: 'all', direction: 'in' }))
        .map(link => link.fromPageId)
        .sort();
    expect(await linksTo(rota.id)).toEqual([hub.id, timeline.id].sort());

    const made = await flush([{ op: 'upsert', item: { sourceId: 'oncall', title: 'Rota|On call', body: 'x' } }]);
    expect(made).toMatchObject({ created: 1, refused: [], pending: false });
    const oncall = await storage.getPageByPath({ scopeId: scope!.id, path: ['notion', 'oncall'], read: 'all' });
    expect(oncall?.name).toBe('Rota|On call');
    expect(await linksTo(rota.id)).toEqual([hub.id, timeline.id].sort());
    expect(await linksTo(oncall!.id)).toEqual([]);
  });

  it('resolves item lookups an earlier flush left waiting in host state, then clears them', async () => {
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
    let started = await host.startRun('b1');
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
    await flush([{ op: 'upsert', item: { sourceId: 'home', title: 'Home', body: 'home' } }]);
    const storage = await knowledge.getStorage();
    const [scope] = await storage.getScopesByAddress(['docs:acme']);
    // A page the item names exists, but the item was written before it and its link never resolved.
    const rota = await storage.createPage({
      parentId: scope!.id,
      key: 'rota',
      name: 'Rota',
      provenance: { author: 'user:alex' },
    });
    const timeline = await storage.createPage({
      parentId: scope!.id,
      key: 'general',
      name: '#general',
      provenance: { author: 'user:alex' },
    });
    await storage.sequences!.markSequence({ pageId: timeline.id });
    await storage.sequences!.upsertItems({
      sequenceId: timeline.id,
      items: [
        {
          externalId: 'm1',
          occurredAt: new Date(Date.UTC(2026, 0, 1)),
          body: 'ask [[Rota]]',
          writtenBy: 'user:alex',
          resolvedSchema: null,
          bodyLinks: [{ ref: 'rota', toPageId: null, count: 1 }],
        },
      ],
    });
    const linksTo = async () =>
      (await storage.listPageLinks({ pageIds: [rota.id], read: 'all', direction: 'in' })).map(link => link.fromPageId);
    expect(await linksTo()).toEqual([]);
    const importers = storage.importers!;
    await importers.setState('b1', {
      [KNOWLEDGE_IMPORT_ITEM_LINKS_PENDING_KEY]: JSON.stringify({ refs: ['rota'], toPageIds: [] }),
    });

    const settled = await flush([]);
    expect(settled).toMatchObject({ pending: false });
    expect(await linksTo()).toEqual([timeline.id]);
    expect((await importers.getState('b1'))[KNOWLEDGE_IMPORT_ITEM_LINKS_PENDING_KEY] ?? '').toBe('');
  });

  it('chains item-only repairs across runs until all 250 items are repaired', async () => {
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
    let started = await host.startRun('b1');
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
    await flush([{ op: 'upsert', item: { sourceId: 'home', title: 'Home', body: 'home' } }]);
    const storage = await knowledge.getStorage();
    const [scope] = await storage.getScopesByAddress(['docs:acme']);
    const rota = await storage.createPage({
      parentId: scope!.id,
      key: 'rota',
      name: 'Rota',
      provenance: { author: 'user:alex' },
    });
    const timeline = await storage.createPage({
      parentId: scope!.id,
      key: 'general',
      name: '#general',
      provenance: { author: 'user:alex' },
    });
    await storage.sequences!.markSequence({ pageId: timeline.id });
    // Each item's link already resolves to Rota, so listing by Rota keeps returning every one of them.
    const [bodyLinks] = await knowledgeItemBodyLinks(storage, timeline, ['ask [[Rota]]']);
    expect(bodyLinks).toEqual([{ ref: 'rota', toPageId: rota.id, toItemId: null, count: 1 }]);
    await storage.sequences!.upsertItems({
      sequenceId: timeline.id,
      items: Array.from({ length: 250 }, (_, i) => ({
        externalId: `m${i}`,
        occurredAt: new Date(Date.UTC(2026, 0, 1, 0, i)),
        body: 'ask [[Rota]]',
        writtenBy: 'user:alex',
        resolvedSchema: null,
        bodyLinks,
      })),
    });
    const importers = storage.importers!;
    const pending = async () => (await importers.getState('b1'))[KNOWLEDGE_IMPORT_ITEM_LINKS_PENDING_KEY] ?? '';
    await importers.setState('b1', {
      [KNOWLEDGE_IMPORT_ITEM_LINKS_PENDING_KEY]: JSON.stringify({ refs: [], toPageIds: [rota.id] }),
    });
    const writes = vi.spyOn(storage.sequences!, 'replaceItemLinks');
    const targets = { refs: [], toPageIds: [rota.id] };
    expect(await repairKnowledgeItemLinks(storage, targets, { limit: 100, until: Date.now() - 1 })).toEqual({
      repaired: 0,
      left: targets,
    });
    expect(writes).not.toHaveBeenCalled();
    const written = new Set<string>();
    const slices: number[] = [];
    const states: string[] = [];
    for (let slice = 0; slice < 3; slice++) {
      writes.mockClear();
      await flush([]);
      slices.push(writes.mock.calls.length);
      for (const [input] of writes.mock.calls) written.add(input.itemId);
      states.push(await pending());
      expect(
        await host.finishRun({
          runId: started.runId,
          generation: started.generation,
          outcome: 'succeeded',
          backlog: false,
          lastSeq: seq,
        }),
      ).toMatchObject({ chain: slice < 2 });
      if (slice < 2) {
        started = await host.startRun('b1');
        if (started.status !== 'started') throw new Error('not started');
        seq = started.lastSeq;
      }
    }
    expect(slices).toEqual([100, 100, 50]);
    expect(written.size).toBe(250);
    expect(states[0]).not.toBe('');
    expect(states[1]).not.toBe('');
    expect(states[2]).toBe('');
  });

  it('keeps the items past the first chunk waiting when a flush saves page by page', async () => {
    const knowledge = new Knowledge({
      storage: new InMemoryStore(),
      scopes: { 'docs:$orgId': {} },
      importers: [
        new (class extends KnowledgeImporter({ id: 'notes', label: 'Notes' }) {
          async import(_: KnowledgeImporterContext<Record<string, never>, never>) {}
        })({ id: 'b1', target: 'docs:acme#notion' }),
      ],
    });
    const storage = await knowledge.getStorage();
    // Without batched page writes, each flush saves page by page.
    storage.applyPageWrites = undefined;
    const host = knowledge.importers!.host;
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
    await flush([{ op: 'upsert', item: { sourceId: 'home', title: 'Home', body: 'home' } }]);
    const [scope] = await storage.getScopesByAddress(['docs:acme']);
    const timeline = await storage.createPage({
      parentId: scope!.id,
      key: 'general',
      name: '#general',
      provenance: { author: 'user:alex' },
    });
    await storage.sequences!.markSequence({ pageId: timeline.id });
    await storage.sequences!.upsertItems({
      sequenceId: timeline.id,
      items: Array.from({ length: 150 }, (_, n) => ({
        externalId: `m${n}`,
        occurredAt: new Date(Date.UTC(2026, 0, 1, 0, n)),
        body: 'ask [[Rota]]',
        writtenBy: 'user:alex',
        resolvedSchema: null,
        bodyLinks: [{ ref: 'rota', toPageId: null, count: 1 }],
      })),
    });
    const linking = async (pageId: string) => {
      let count = 0;
      let after;
      for (;;) {
        const page = await storage.listItemLinksTo({ pageId, read: 'all', ...(after ? { after } : {}) });
        count += page.edges.length;
        if (!page.more) return count;
        after = page.edges.at(-1)!.from;
      }
    };
    const pending = async () =>
      (await storage.importers!.getState('b1'))[KNOWLEDGE_IMPORT_ITEM_LINKS_PENDING_KEY] ?? '';

    await flush([{ op: 'upsert', item: { sourceId: 'rota', title: 'Rota', body: 'who is on call' } }]);
    const page = await storage.getPageByPath({ scopeId: scope!.id, path: ['notion', 'rota'], read: 'all' });
    // The page's own refresh resolves one chunk; the rest wait for a settle slice.
    expect(await linking(page!.id)).toBe(100);
    expect(await pending()).not.toBe('');

    await flush([]);
    expect(await linking(page!.id)).toBe(150);
    expect(await pending()).toBe('');
  });
});
