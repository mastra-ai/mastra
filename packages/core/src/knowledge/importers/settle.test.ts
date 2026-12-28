import { describe, expect, it, vi } from 'vitest';
import { InMemoryStore } from '../../storage';
import { KnowledgeTransactionDeadlineError } from '../../storage/domains/knowledge/base';
import { Knowledge } from '../index';
import { KnowledgeImporter } from './define';
import type { KnowledgeImporterContext } from './define';
import { knowledgeImporterFlushDigest } from './host';
import * as overlay from './overlay';
import { applyKnowledgeImportFlush } from './sink';
import type { KnowledgeImporterOp, KnowledgeImportItem } from './types';

/**
 * Settle work (r347 O3 §C, §C′, §C″): pages that arrived before their parent are moved under it,
 * and links written once their target exists, a bounded slice per flush; the run chains on what's
 * left only when settling made progress.
 */

const upsert = (item: Partial<KnowledgeImportItem> & { sourceId: string }): KnowledgeImporterOp => ({
  op: 'upsert',
  item: { title: item.sourceId.toUpperCase(), body: `body of ${item.sourceId}`, ...item },
});

function setup(store = new InMemoryStore(), revision = 'v1') {
  let passes: KnowledgeImporterOp[][] = [];
  class TestKnowledge extends Knowledge {
    readonly warn = vi.spyOn(this.logger, 'warn');
  }
  const knowledge = new TestKnowledge({
    storage: store,
    propertySchemas: {
      records: { revision, types: { note: { propertiesSchema: { type: 'object', properties: {} } } } },
    },
    scopes: { 'docs:$orgId': {} },
    importers: [
      new (class extends KnowledgeImporter({ id: 'notes', label: 'Notes' }) {
        async import(ctx: KnowledgeImporterContext<Record<string, never>, never>) {
          for (const op of passes.shift() ?? []) {
            if (op.op === 'upsert') await ctx.items.upsert(op.item);
            else if (op.op === 'remove') await ctx.items.remove(op.sourceId);
          }
          if (passes.length) ctx.reportBacklog();
        }
      })({ id: 'b1', target: 'docs:acme#notion' }),
    ],
  });
  const host = knowledge.importers!.host;
  const page = async (path: string) => {
    const storage = await knowledge.getStorage();
    const [scope] = await storage.getScopesByAddress(['docs:acme']);
    return scope ? storage.getPageByPath({ scopeId: scope.id, path: path.split('/'), read: 'all' }) : null;
  };
  const start = async () => {
    const started = await host.startRun('b1');
    if (started.status !== 'started') throw new Error('not started');
    let seq = started.lastSeq;
    const flush = async (ops: KnowledgeImporterOp[]) => {
      seq++;
      return host.flush({
        runId: started.runId,
        generation: started.generation,
        seq,
        digest: await knowledgeImporterFlushDigest({ ops }),
        ops,
      });
    };
    const finish = (backlog = false) =>
      host.finishRun({
        runId: started.runId,
        generation: started.generation,
        outcome: 'succeeded',
        backlog,
        lastSeq: seq,
      });
    return { started, flush, finish };
  };
  const run = (next: KnowledgeImporterOp[][]) => {
    passes = next;
    return knowledge.importers!.run('b1');
  };
  return { knowledge, host, page, start, run };
}

const children = (n: number) =>
  Array.from({ length: n }, (_, i) => upsert({ sourceId: `c${String(i).padStart(3, '0')}`, parent: 'p' }));

describe('importer settle', () => {
  it('rolls back a new target when the last write for a repeated source is invalid', async () => {
    const { knowledge, page, start } = setup();
    const { flush } = await start();
    const receipt = await flush([upsert({ sourceId: 'a' }), upsert({ sourceId: 'a', schema: 'missing' })]);
    expect(receipt.refused).toEqual([{ sourceId: 'a', reason: 'invalid' }]);
    expect(await page('notion')).toBeFalsy();
    expect((await (await knowledge.getStorage()).importers!.getBinding('b1'))!.anchorPageId).toBeFalsy();
  });
  it('does not create an anchor for a missing removal alongside a refused write', async () => {
    const { knowledge, page, start } = setup();
    const { flush } = await start();
    const receipt = await flush([upsert({ sourceId: 'a', schema: 'missing' }), { op: 'remove', sourceId: 'absent' }]);
    expect(receipt.refused).toEqual([{ sourceId: 'a', reason: 'invalid' }]);
    expect(await page('notion')).toBeFalsy();
    expect((await (await knowledge.getStorage()).importers!.getBinding('b1'))!.anchorPageId).toBeFalsy();
  });
  it('keeps a real removal when the only write is refused without an anchor', async () => {
    const { knowledge, page, start } = setup();
    const { flush } = await start();
    await flush([upsert({ sourceId: 'old' })]);
    const storage = await knowledge.getStorage();
    const anchor = (await page('notion'))!;
    expect(await storage.importers!.setBindingAnchor({ bindingId: 'b1', expected: anchor.id, pageId: null })).toBe(
      true,
    );
    const receipt = await flush([upsert({ sourceId: 'a', schema: 'missing' }), { op: 'remove', sourceId: 'old' }]);
    expect(receipt).toMatchObject({ removed: 1, refused: [{ sourceId: 'a', reason: 'invalid' }] });
    expect(await page('notion/old')).toBeFalsy();
    expect((await storage.importers!.getBinding('b1'))!.anchorPageId).toBeNull();
  });
  it('isolates schema drift during removal and settlement from valid siblings', async () => {
    const store = new InMemoryStore();
    const first = await setup(store).start();
    const facts = { schema: 'records', type: 'note', properties: {} };
    expect(
      await first.flush([
        upsert({ sourceId: 'p', ...facts }),
        upsert({ sourceId: 'child', parent: 'p' }),
        upsert({ sourceId: 'waiting', parent: 'later', ...facts }),
      ]),
    ).toMatchObject({ created: 3 });
    await first.finish();
    const { knowledge, page, start } = setup(store, 'v2');
    // As in a database that stored no definitions, so nothing says what fits the earlier revision.
    vi.spyOn(await knowledge.getStorage(), 'listSchemaDefinitions').mockResolvedValue([]);
    const parent = await page('notion/p');
    const waiting = await page('notion/waiting');
    const { flush } = await start();
    const receipt = await flush([{ op: 'remove', sourceId: 'p' }, upsert({ sourceId: 'later' })]);
    expect(receipt.refused).toEqual([{ sourceId: 'p', reason: 'invalid' }]);
    expect(await page('notion/p')).toEqual(parent);
    expect(await page('notion/waiting')).toEqual(waiting);
    expect(await page('notion/later')).toBeTruthy();
  });
  it('counts both folder absorption moves in timeout counters before the final move', async () => {
    const { knowledge, start } = setup();
    const { flush } = await start();
    await flush([
      upsert({ sourceId: 'child', path: ['folder', 'child'] }),
      upsert({ sourceId: 'item', path: ['folder', 'old'] }),
    ]);
    const storage = await knowledge.getStorage();
    const stop = vi.spyOn(storage, 'deletePage').mockRejectedValueOnce(new KnowledgeTransactionDeadlineError());
    try {
      await expect(flush([upsert({ sourceId: 'item', path: ['folder'], properties: {} })])).rejects.toThrow();
      expect(knowledge.warn).toHaveBeenCalledWith(expect.stringContaining('moves=2 linkingVisits=0'));
    } finally {
      stop.mockRestore();
    }
  });

  it.each(['regather', 'persist'])('keeps timeout counters only for a completed plan: %s', async phase => {
    const { knowledge, start } = setup();
    const { flush } = await start();
    await flush([
      upsert({ sourceId: 'child' }),
      upsert({ sourceId: 'parent' }),
      upsert({ sourceId: 'ref', links: [{ sourceId: 'child' }] }),
    ]);
    const storage = await knowledge.getStorage();
    const timeout = new KnowledgeTransactionDeadlineError();
    const save = vi.spyOn(storage, 'applyPageWrites').mockRejectedValueOnce(timeout);
    const gather = vi.spyOn(overlay, 'gatherImportRows');
    const defer = vi.spyOn(overlay.ImportOverlay.prototype, 'deferLinks');
    if (phase === 'regather')
      defer.mockImplementationOnce(() => {
        gather.mockRejectedValueOnce(timeout);
        throw new overlay.KnowledgeImportNotGatheredError('late link');
      });
    try {
      await expect(flush([upsert({ sourceId: 'child', parent: 'parent' })])).rejects.toThrow();
      expect(save).toHaveBeenCalledTimes(phase === 'persist' ? 1 : 0);
      expect(knowledge.warn).toHaveBeenCalledWith(
        expect.stringContaining(phase === 'persist' ? 'moves=1 linkingVisits=1' : 'moves=0 linkingVisits=0'),
      );
    } finally {
      save.mockRestore();
      gather.mockRestore();
      defer.mockRestore();
    }
  });

  it('refuses to absorb a folder with structured facts when moving an item', async () => {
    const { knowledge, page, start } = setup();
    const { flush } = await start();
    await flush([
      upsert({ sourceId: 'child', path: ['folder', 'child'] }),
      upsert({ sourceId: 'item', path: ['old'] }),
    ]);
    const folder = (await page('notion/folder'))!;
    await knowledge.upsertPage({
      scope: 'docs:acme',
      path: 'notion/folder',
      name: folder.name,
      expected: folder,
      properties: { retain: true },
    });
    const snapshot = () => Promise.all(['notion/folder', 'notion/folder/child', 'notion/old'].map(page));
    const before = await snapshot();
    expect(before[0]?.properties).toEqual({ retain: true });
    expect(before.every(Boolean)).toBe(true);
    const receipt = await flush([upsert({ sourceId: 'item', path: ['folder'] })]);
    expect(receipt.refused).toEqual([{ sourceId: 'item', reason: 'occupied' }]);
    expect(await snapshot()).toEqual(before);
  });
  it('settles an empty flush after the target was deleted', async () => {
    const { knowledge, page, start } = setup();
    const { flush } = await start();
    await flush([upsert({ sourceId: 'a' })]);
    const storage = await knowledge.getStorage();
    for (const path of ['notion/a', 'notion']) {
      const current = (await page(path))!;
      await storage.deletePage({ id: current.id, expectedVersion: current.version, deletedBy: 'user:alex' });
    }
    expect((await storage.importers!.getBinding('b1'))!.anchorPageId).toBeTruthy();
    await flush([]);
    expect((await storage.importers!.getBinding('b1'))!.anchorPageId).toBeNull();
  });
  it('moves a page under its parent and writes its link once they arrive in a later flush', async () => {
    const { page, start } = setup();
    const { flush } = await start();
    expect(
      await flush([upsert({ sourceId: 'c1', parent: 'p1', links: [{ sourceId: 'p1', rel: 'up' }] })]),
    ).toMatchObject({ created: 1, pending: false });
    expect((await page('notion/c1'))?.body).toBe('body of c1');

    expect(await flush([upsert({ sourceId: 'p1' })])).toMatchObject({
      created: 1,
      moved: 1,
      updated: 1,
      pending: false,
    });
    expect(await page('notion/c1')).toBeNull();
    expect((await page('notion/p1/c1'))?.body).toBe('body of c1\n\nLinks:\n- up: [[docs:acme#notion/p1]]');

    // Upserting the same item again renders the same body: nothing changes.
    expect(
      await flush([upsert({ sourceId: 'c1', parent: 'p1', links: [{ sourceId: 'p1', rel: 'up' }] })]),
    ).toMatchObject({ unchanged: 1, updated: 0, moved: 0 });
  });

  it('reindexes a page a settle slice moved and whose own links it rewrote', async () => {
    const { knowledge, page, start } = setup();
    const { flush } = await start();
    // b waits for p and links to c, which sits under b: moving b moves c's path too.
    await flush([
      upsert({ sourceId: 'b', parent: 'p', links: [{ sourceId: 'c' }] }),
      upsert({ sourceId: 'c', parent: 'b' }),
    ]);
    expect((await page('notion/b'))?.body).toBe('body of b\n\nLinks:\n- [[docs:acme#notion/b/c]]');
    const storage = await knowledge.getStorage();
    const result = await storage.transaction(async tx => {
      const binding = (await tx.importers!.getBinding('b1'))!;
      const [scope] = await tx.getScopesByAddress(['docs:acme']);
      return applyKnowledgeImportFlush({
        storage: tx,
        importers: tx.importers!,
        binding,
        scope: scope!,
        runId: 'r',
        ops: [upsert({ sourceId: 'p' })],
        provenance: { author: 'test' },
        settle: { after: null, candidates: 200, moves: 50, until: Date.now() + 10_000 },
      });
    });
    const moved = await page('notion/p/b');
    expect(moved?.body).toBe('body of b\n\nLinks:\n- [[docs:acme#notion/p/b/c]]');
    expect(result.embeds).toContainEqual({ kind: 'index', pageId: moved!.id });
    expect(result.counts).toMatchObject({ created: 1, moved: 1, updated: 1 });
  });

  it('settles at most 50 moves per flush, and empty flushes carry on until the pass ends', async () => {
    const { page, start } = setup();
    const { flush } = await start();
    await flush(children(120));
    expect(await flush([upsert({ sourceId: 'p' })])).toMatchObject({ created: 1, moved: 50, pending: true });
    expect(await flush([])).toMatchObject({ moved: 50, pending: true });
    expect(await flush([])).toMatchObject({ moved: 20, pending: false });
    expect(await page('notion/p/c119')).not.toBeNull();
    expect(await page('notion/c000')).toBeNull();
    expect(await flush([])).toMatchObject({ moved: 0, created: 0, pending: false });
  });

  it('stops a slice at its candidate and time caps and resumes where it stopped', async () => {
    const { knowledge, start } = setup();
    const { flush } = await start();
    await flush(children(5));
    await flush([upsert({ sourceId: 'p' })]);
    const storage = await knowledge.getStorage();
    const slice = (budget: { after: string | null; candidates: number; until: number }) =>
      storage.transaction(async tx => {
        const binding = (await tx.importers!.getBinding('b1'))!;
        const [scope] = await tx.getScopesByAddress(['docs:acme']);
        return (
          await applyKnowledgeImportFlush({
            storage: tx,
            importers: tx.importers!,
            binding,
            scope: scope!,
            runId: 'r',
            ops: [],
            provenance: { author: 'test' },
            settle: { ...budget, moves: 50 },
          })
        ).settle;
      });
    // Already settled by the flush that brought the parent; put some back.
    for (const id of ['c001', 'c002', 'c003']) {
      const node = (await storage.importers!.getNode('b1', id))!;
      await storage.importers!.saveNode({ ...node, unsettled: true });
    }
    expect(await slice({ after: null, candidates: 10, until: Date.now() - 1 })).toEqual({
      pending: true,
      cursor: null,
      settled: 0,
      fromStart: true,
    });
    expect(await slice({ after: null, candidates: 2, until: Date.now() + 10_000 })).toEqual({
      pending: true,
      cursor: 'c002',
      settled: 0,
      fromStart: true,
    });
    expect(await slice({ after: 'c002', candidates: 2, until: Date.now() + 10_000 })).toEqual({
      pending: false,
      cursor: null,
      settled: 0,
      fromStart: false,
    });
    expect((await storage.importers!.listNodes('b1', { unsettled: true })).items).toEqual([]);
  });

  it('chains on settle work left only when settling made progress, and replays both decisions', async () => {
    const { start } = setup();
    const first = await start();
    await first.flush(children(60));
    const receipt = await first.flush([upsert({ sourceId: 'p' })]);
    expect(receipt).toMatchObject({ moved: 50, pending: true });
    const finished = await first.finish();
    expect(finished).toMatchObject({ backlog: false, chain: true });
    expect(await first.finish()).toEqual(finished);

    // A run whose items wait on a parent that never arrives: nothing to chain on.
    const second = await start();
    expect(await second.flush([upsert({ sourceId: 'orphan', parent: 'never' })])).toMatchObject({ pending: false });
    expect(await second.finish()).toMatchObject({ chain: false });
  });

  it('a run drains its settle work with empty flushes after the importer is done', async () => {
    const { page, run } = setup();
    const receipt = await run([[...children(120), upsert({ sourceId: 'p' })]]);
    expect(receipt).toMatchObject({ outcome: 'succeeded', chain: false, counts: { created: 121 } });
    expect(await page('notion/p/c000')).not.toBeNull();
    expect(await page('notion/p/c119')).not.toBeNull();
  });

  it('a parent that never arrives finishes one run without a chain', async () => {
    const { run } = setup();
    expect(await run([[upsert({ sourceId: 'orphan', parent: 'never' })]])).toMatchObject({
      outcome: 'succeeded',
      chain: false,
    });
  });

  it('stops settling after three settle flushes in a row time out, and then does not chain', async () => {
    const { knowledge, page, start } = setup();
    const { started, flush } = await start();
    await flush(children(120));
    expect(await flush([upsert({ sourceId: 'p' })])).toMatchObject({ moved: 50, pending: true });

    const storage = await knowledge.getStorage();
    const transaction = storage.transaction.bind(storage);
    let failing = true;
    // The settle slice does its work and then runs out of time, as on Postgres: rolled back.
    (storage as { transaction: typeof storage.transaction }).transaction = (async (work: any, options: any) =>
      transaction(async (tx: any) => {
        const result = await work(tx);
        if (failing && result && typeof result === 'object' && 'pending' in result) {
          throw new KnowledgeTransactionDeadlineError();
        }
        return result;
      }, options)) as typeof storage.transaction;

    const ops: KnowledgeImporterOp[] = [];
    const digest = await knowledgeImporterFlushDigest({ ops });
    const resend = () =>
      knowledge.importers!.host.flush({ runId: started.runId, generation: started.generation, seq: 3, digest, ops });
    const timeouts: string[] = [];
    for (let i = 0; i < 3; i++) {
      await expect(resend()).rejects.toMatchObject({ status: 503 });
      timeouts.push((await storage.importers!.getState('b1'))['mastra:settle:timeouts']!);
    }
    expect(knowledge.warn).toHaveBeenCalledWith(expect.stringContaining('stage=receipt'));
    expect(timeouts).toEqual([1, 2, 3].map(n => `${started.runId}:${n}`));
    expect(await page('notion/c119')).not.toBeNull();

    failing = false;
    // Settling is off for the rest of the run: the slice that timed out three times isn't tried again.
    expect(await resend()).toMatchObject({ seq: 3, moved: 0, pending: false });
    expect(
      await knowledge.importers!.host.finishRun({
        runId: started.runId,
        generation: started.generation,
        outcome: 'succeeded',
        backlog: false,
        lastSeq: 3,
      }),
    ).toMatchObject({ chain: false });
  });

  it('does not count a timeout that came before the settle slice started', async () => {
    const { knowledge, start } = setup();
    const { started, flush } = await start();
    await flush(children(60));
    const storage = await knowledge.getStorage();
    const transaction = storage.transaction.bind(storage);
    let failing = true;
    (storage as { transaction: typeof storage.transaction }).transaction = (async (work: any, options: any) => {
      // Times out waiting for a lock, before any of the flush ran.
      if (failing && options?.deadlineAt) throw new KnowledgeTransactionDeadlineError();
      return transaction(work, options);
    }) as typeof storage.transaction;
    const ops = [upsert({ sourceId: 'p' })];
    const digest = await knowledgeImporterFlushDigest({ ops });
    const send = () =>
      knowledge.importers!.host.flush({ runId: started.runId, generation: started.generation, seq: 2, digest, ops });
    for (let i = 0; i < 3; i++) await expect(send()).rejects.toMatchObject({ status: 503 });
    expect((await storage.importers!.getState('b1'))['mastra:settle:timeouts']).toBeUndefined();
    expect(knowledge.warn).toHaveBeenCalledWith(
      expect.stringMatching(/seq=2 stage=begin beginMs=\d+ locksMs=0 checksMs=0 pagesMs=0 itemsMs=0 receiptMs=0$/),
    );
    failing = false;
    expect(await send()).toMatchObject({ created: 1, moved: 50, pending: true });
  });

  it("keeps the host's own state out of the importer's reach", async () => {
    const { host, start } = setup();
    const { started, flush, finish } = await start();
    await flush([...children(60), upsert({ sourceId: 'p' })]);
    await flush([]);
    const ops: KnowledgeImporterOp[] = [];
    const state = { 'mastra:settle:cursor': 'z' };
    await expect(
      host.flush({
        runId: started.runId,
        generation: started.generation,
        seq: 3,
        digest: await knowledgeImporterFlushDigest({ ops, state }),
        ops,
        state,
      }),
    ).rejects.toMatchObject({ status: 400 });
    await finish();
    const next = await host.startRun('b1');
    if (next.status !== 'started') throw new Error('not started');
    expect(next.state).toEqual({});
  });
});
