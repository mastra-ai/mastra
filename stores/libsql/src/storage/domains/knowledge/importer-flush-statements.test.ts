import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createClient } from '@libsql/client';
import type { Client } from '@libsql/client';
import { Knowledge, KnowledgeImporter, knowledgeImporterFlushDigest } from '@mastra/core/knowledge';
import type { KnowledgeImporterContext, KnowledgeImporterOp } from '@mastra/core/knowledge';
import { afterAll, describe, expect, it, vi } from 'vitest';

import { LibSQLStore } from '../../index';

vi.setConfig({ testTimeout: 120_000, hookTimeout: 60_000 });

const dir = mkdtempSync(join(tmpdir(), 'knowledge-flush-statements-'));
const client = createClient({ url: `file:${join(dir, 'knowledge.db')}` });
afterAll(async () => {
  client.close();
  rmSync(dir, { recursive: true, force: true });
});

class Notes extends KnowledgeImporter({ id: 'notes', label: 'Notes' }) {
  async import(_: KnowledgeImporterContext<Record<string, never>, never>) {}
}

/** n pages under one root, every fourth the parent of the next three, each linking the one before. */
const pages = (n: number, tag: string, body = 'body'): KnowledgeImporterOp[] =>
  Array.from({ length: n }, (_, i) => ({
    op: 'upsert',
    item: {
      sourceId: `${tag}-${i}`,
      title: `${tag} page ${i}`,
      body: `${body} ${i}`,
      parent: i % 4 ? `${tag}-${i - (i % 4)}` : 'root',
      links: i ? [{ sourceId: `${tag}-${i - 1}` }] : [],
    },
  }));

/**
 * n pages by path under a folder named for `tag`, every fourth the parent of the next three, each
 * linking the one before. Children first sends each group's children before its parent: they make
 * the parent's folder, which the parent then takes over in the same flush.
 */
const byPath = (n: number, tag: string, { body = 'body', childrenFirst = false } = {}): KnowledgeImporterOp[] => {
  const ops: KnowledgeImporterOp[] = Array.from({ length: n }, (_, i) => ({
    op: 'upsert',
    item: {
      sourceId: `${tag}-${i}`,
      title: `${tag} page ${i}`,
      body: `${body} ${i}`,
      path: i % 4 ? [tag, `${i - (i % 4)}`, `${i}`] : [tag, `${i}`],
      links: i ? [{ sourceId: `${tag}-${i - 1}` }] : [],
    },
  }));
  if (!childrenFirst) return ops;
  const groups = Array.from({ length: Math.ceil(n / 4) }, (_, g) => ops.slice(g * 4, g * 4 + 4));
  return groups.flatMap(([parent, ...children]) => [...children, parent!]);
};

/**
 * A started run on `pathClient`'s store whose `flush` saves one flush and counts its statements: the
 * save's, up to the settle slice's first read of unsettled nodes, and the slice's.
 */
async function measuredRun(pathClient: Client, id: string) {
  return (await measuredRuns(pathClient, id, ['b1']))('b1');
}

/** {@link measuredRun} for each of `bindingIds`, all importing into the same target: one run each, started on demand. */
async function measuredRuns(pathClient: Client, id: string, bindingIds: string[]) {
  const knowledge = new Knowledge({
    scopes: { 'docs:$orgId': {} },
    storage: new LibSQLStore({ id, client: pathClient }),
    importers: bindingIds.map(bindingId => new Notes({ id: bindingId, target: 'docs:acme#site' })),
  });
  return (bindingId: string) => measuredFlush(knowledge, pathClient, bindingId);
}

async function measuredFlush(knowledge: Knowledge, pathClient: Client, bindingId: string) {
  const host = knowledge.importers!.host;
  const started = await host.startRun(bindingId);
  if (started.status !== 'started') throw new Error('run did not start');
  const importers = (await knowledge.getStorage()).importers!;
  let seq = 0;
  return async (ops: KnowledgeImporterOp[]) => {
    let statements = 0;
    let settleFrom: number | null = null;
    const open = pathClient.transaction.bind(pathClient);
    const run = pathClient.execute.bind(pathClient);
    const runBatch = pathClient.batch.bind(pathClient);
    const execute = vi.spyOn(pathClient, 'execute').mockImplementation(statement => {
      statements++;
      return run(statement);
    });
    const batch = vi.spyOn(pathClient, 'batch').mockImplementation((list, mode) => {
      statements += list.length;
      return runBatch(list, mode);
    });
    const transaction = vi.spyOn(pathClient, 'transaction').mockImplementation(async mode => {
      const tx = await open(mode);
      const txRun = tx.execute.bind(tx);
      tx.execute = (statement => {
        statements++;
        return txRun(statement);
      }) as typeof tx.execute;
      return tx;
    });
    const proto = Object.getPrototypeOf(importers) as typeof importers;
    const listNodes = proto.listNodes;
    const marker = vi
      .spyOn(proto, 'listNodes')
      .mockImplementation(function (this: typeof importers, bindingId, options) {
        if (options?.unsettled && settleFrom === null) settleFrom = statements;
        return listNodes.call(this, bindingId, options);
      });
    try {
      const receipt = await host.flush({
        runId: started.runId,
        generation: started.generation,
        seq: ++seq,
        digest: await knowledgeImporterFlushDigest({ ops }),
        ops,
      });
      return { receipt, save: settleFrom ?? statements, settle: statements - (settleFrom ?? statements) };
    } finally {
      marker.mockRestore();
      execute.mockRestore();
      batch.mockRestore();
      transaction.mockRestore();
    }
  };
}

describe('importer flush statements (LibSQL)', () => {
  it('refuses a NUL item while importing valid siblings without truncation', async () => {
    const nulClient = createClient({ url: `file:${join(dir, 'nul.db')}` });
    try {
      const flush = await measuredRun(nulClient, 'nul-items');
      const ops: KnowledgeImporterOp[] = [
        { op: 'upsert', item: { sourceId: 'general', title: 'General', body: '', sequence: {} } },
        ...['before', 'bad\u0000suffix', 'after'].map(
          (body, i): KnowledgeImporterOp => ({
            op: 'sequenceItem',
            sequence: 'general',
            sequenceItem: { externalId: `m${i}`, body, occurredAt: '2026-11-23T12:00:00Z' },
          }),
        ),
      ];
      const { receipt } = await flush(ops);
      expect(receipt.items).toMatchObject({ created: 2, refused: 1 });
      const rows = await nulClient.execute(
        'SELECT externalId, body FROM mastra_knowledge_sequence_items ORDER BY externalId',
      );
      expect(rows.rows.map(row => [row.externalId, row.body])).toEqual([
        ['m0', 'before'],
        ['m2', 'after'],
      ]);
    } finally {
      nulClient.close();
    }
  });

  it('saves 5, 20 or 40 pages in at most 60 statements, settle slice included', async () => {
    const knowledge = new Knowledge({
      scopes: { 'docs:$orgId': {} },
      storage: new LibSQLStore({ id: 'flush-statements', client }),
      importers: [new Notes({ id: 'b1', target: 'docs:acme#site' })],
    });
    const host = knowledge.importers!.host;
    const started = await host.startRun('b1');
    if (started.status !== 'started') throw new Error('run did not start');
    let seq = 0;
    const flush = async (ops: KnowledgeImporterOp[]) => {
      // Every statement, on the client and on each transaction the flush opens.
      const calls = { length: 0 };
      const query = { mock: { calls } };
      const open = client.transaction.bind(client);
      const execute = vi.spyOn(client, 'execute');
      const batch = vi.spyOn(client, 'batch');
      const transaction = vi.spyOn(client, 'transaction').mockImplementation(async mode => {
        const tx = await open(mode);
        const run = tx.execute.bind(tx);
        tx.execute = (statement => {
          calls.length++;
          return run(statement);
        }) as typeof tx.execute;
        return tx;
      });
      try {
        const receipt = await host.flush({
          runId: started.runId,
          generation: started.generation,
          seq: ++seq,
          digest: await knowledgeImporterFlushDigest({ ops }),
          ops,
        });
        return {
          receipt,
          statements:
            query.mock.calls.length +
            execute.mock.calls.length +
            batch.mock.calls.reduce((sum, [statements]) => sum + statements.length, 0),
        };
      } finally {
        execute.mockRestore();
        batch.mockRestore();
        transaction.mockRestore();
      }
    };
    await flush([{ op: 'upsert', item: { sourceId: 'root', title: 'Root', body: 'root' } }]);
    for (const n of [5, 20, 40]) {
      const created = await flush(pages(n, `c${n}`));
      expect(created.receipt).toMatchObject({ created: n, refused: [], pending: false });
      expect(created.receipt).not.toHaveProperty('fallback');
      expect(created.statements).toBeLessThanOrEqual(60);
      const edited = await flush(pages(n, `c${n}`, 'edited'));
      expect(edited.receipt).toMatchObject({ updated: n, refused: [], pending: false });
      expect(edited.statements).toBeLessThanOrEqual(60);
    }
  });

  it('places and fills 5, 40 or 200 pages whose text comes later in as few statements', async () => {
    const fillClient = createClient({ url: `file:${join(dir, 'fills.db')}` });
    const knowledge = new Knowledge({
      scopes: { 'docs:$orgId': {} },
      storage: new LibSQLStore({ id: 'fill-statements', client: fillClient }),
      importers: [new Notes({ id: 'b1', target: 'docs:acme#site' })],
    });
    const host = knowledge.importers!.host;
    const run = await host.startRun('b1');
    if (run.status !== 'started') throw new Error('run did not start');
    let seq = 0;
    const flush = async (ops: KnowledgeImporterOp[]) => {
      let statements = 0;
      const open = fillClient.transaction.bind(fillClient);
      const execute = vi.spyOn(fillClient, 'execute');
      const transaction = vi.spyOn(fillClient, 'transaction').mockImplementation(async mode => {
        const tx = await open(mode);
        const execute = tx.execute.bind(tx);
        tx.execute = (statement => {
          statements++;
          return execute(statement);
        }) as typeof tx.execute;
        return tx;
      });
      try {
        const digest = await knowledgeImporterFlushDigest({ ops });
        const receipt = await host.flush({ runId: run.runId, generation: run.generation, seq: ++seq, digest, ops });
        return { receipt, statements: statements + execute.mock.calls.length };
      } finally {
        transaction.mockRestore();
        execute.mockRestore();
      }
    };
    const counts: Record<string, number[]> = { declared: [], filled: [], mixed: [] };
    const waiting = async (n: number) => {
      const { items } = await host.listBodies!({ runId: run.runId, generation: run.generation });
      expect(items).toHaveLength(n);
      return items;
    };
    const fills = (items: { sourceId: string; ticket: string }[]): KnowledgeImporterOp[] =>
      items.map(({ sourceId, ticket }, i) => ({
        op: 'fillBody',
        ticket,
        body: `Text of ${sourceId}`,
        links: i ? [{ sourceId: items[i - 1]!.sourceId }] : [],
        fingerprint: `v-${sourceId}`,
      }));
    const declares = (n: number, tag: string): KnowledgeImporterOp[] =>
      Array.from({ length: n }, (_, i) => ({
        op: 'declareBody',
        item: { sourceId: `${tag}-${i}`, title: `${tag} page ${i}`, parent: i % 4 ? `${tag}-${i - (i % 4)}` : 'root' },
      }));
    await flush([{ op: 'upsert', item: { sourceId: 'root', title: 'Root', body: 'root' } }]);
    for (const n of [5, 40, 200]) {
      const declared = await flush(declares(n, `w${n}`));
      expect(declared.receipt).toMatchObject({ created: n, refused: [] });
      counts.declared!.push(declared.statements);
      const filled = await flush(fills(await waiting(n)));
      expect(filled.receipt).toMatchObject({ bodies: { filled: n, skippedEdited: 0, stale: 0 }, refused: [] });
      expect(filled.receipt).not.toHaveProperty('fallback');
      counts.filled!.push(filled.statements);
      await flush(declares(n, `x${n}`));
      const mixed = await flush([...fills(await waiting(n)), ...pages(n, `y${n}`)]);
      expect(mixed.receipt).toMatchObject({ created: n, bodies: { filled: n }, refused: [] });
      expect(mixed.receipt).not.toHaveProperty('fallback');
      counts.mixed!.push(mixed.statements);
    }
    fillClient.close();
    const taken = JSON.stringify(counts);
    expect(Math.max(...counts.declared!), taken).toBeLessThanOrEqual(70);
    expect(Math.max(...counts.filled!), taken).toBeLessThanOrEqual(70);
    expect(Math.max(...counts.mixed!), taken).toBeLessThanOrEqual(115);
  });

  it('writes 200 or 500 sequence items with two sink reads beside the bulk statements', async () => {
    const seqClient = createClient({ url: `file:${join(dir, 'sequence.db')}` });
    const knowledge = new Knowledge({
      scopes: { 'docs:$orgId': {} },
      storage: new LibSQLStore({ id: 'sequence-statements', client: seqClient }),
      importers: [new Notes({ id: 'b1', target: 'docs:acme#site' })],
    });
    const host = knowledge.importers!.host;
    const started = await host.startRun('b1');
    if (started.status !== 'started') throw new Error('run did not start');
    let seq = 0;
    const flush = async (ops: KnowledgeImporterOp[]) => {
      let statements = 0;
      const open = seqClient.transaction.bind(seqClient);
      const run = seqClient.execute.bind(seqClient);
      const runBatch = seqClient.batch.bind(seqClient);
      const execute = vi.spyOn(seqClient, 'execute').mockImplementation(statement => {
        statements++;
        return run(statement);
      });
      const batch = vi.spyOn(seqClient, 'batch').mockImplementation((list, mode) => {
        statements += list.length;
        return runBatch(list, mode);
      });
      const transaction = vi.spyOn(seqClient, 'transaction').mockImplementation(async mode => {
        const tx = await open(mode);
        const txRun = tx.execute.bind(tx);
        tx.execute = (statement => {
          statements++;
          return txRun(statement);
        }) as typeof tx.execute;
        return tx;
      });
      try {
        const receipt = await host.flush({
          runId: started.runId,
          generation: started.generation,
          seq: ++seq,
          digest: await knowledgeImporterFlushDigest({ ops }),
          ops,
        });
        return { receipt, statements };
      } finally {
        execute.mockRestore();
        batch.mockRestore();
        transaction.mockRestore();
      }
    };
    const items = (n: number, tag: string): KnowledgeImporterOp[] =>
      Array.from({ length: n }, (_, i) => ({
        op: 'sequenceItem',
        sequence: 'feed',
        sequenceItem: {
          externalId: `${tag}-${i}`,
          occurredAt: new Date(Date.UTC(2026, 10, 29, 10, 0, 0, i)).toISOString(),
          body: `message ${i}`,
        },
      }));
    try {
      await flush([{ op: 'upsert', item: { sourceId: 'feed', title: 'Feed', body: '', sequence: {} } }]);
      // The same flush with no items is the host's own cost; the items add only the sequence phase.
      const baseline = (await flush([])).statements;
      // Per sequence the sink adds one node read and one sequence read to the store's bulk upsert,
      // which sequence-batch-writes.test.ts pins at 9 statements for 200 items and 21 for 500 (the
      // stamps column cuts a chunk to 55 items, so 500 items take 10 chunks on each of the two chunked
      // statements); inside the flush's transaction that upsert is a savepoint, which adds SAVEPOINT
      // and RELEASE.
      for (const [n, store] of [
        [200, 9],
        [500, 21],
      ] as const) {
        const written = await flush(items(n, `m${n}`));
        expect(written.receipt).toMatchObject({ refused: [], items: { created: n, refused: 0 } });
        expect(written.statements - baseline).toBe(2 + 2 + store);
      }
    } finally {
      seqClient.close();
    }
  });

  it('settles 5, 20 or 40 children whose parent arrives later in at most 60 statements plus three a move', async () => {
    const settleClient = createClient({ url: `file:${join(dir, 'settle.db')}` });
    const knowledge = new Knowledge({
      scopes: { 'docs:$orgId': {} },
      storage: new LibSQLStore({ id: 'settle-statements', client: settleClient }),
      importers: [new Notes({ id: 'b1', target: 'docs:acme#site' })],
    });
    const host = knowledge.importers!.host;
    const started = await host.startRun('b1');
    if (started.status !== 'started') throw new Error('run did not start');
    const importers = (await knowledge.getStorage()).importers!;
    let seq = 0;
    // Statements from the slice's first read of unsettled nodes to the end of the request.
    const flush = async (ops: KnowledgeImporterOp[]) => {
      let statements = 0;
      let settleFrom: number | null = null;
      const open = settleClient.transaction.bind(settleClient);
      const run = settleClient.execute.bind(settleClient);
      const runBatch = settleClient.batch.bind(settleClient);
      const execute = vi.spyOn(settleClient, 'execute').mockImplementation(statement => {
        statements++;
        return run(statement);
      });
      const batch = vi.spyOn(settleClient, 'batch').mockImplementation((list, mode) => {
        statements += list.length;
        return runBatch(list, mode);
      });
      const transaction = vi.spyOn(settleClient, 'transaction').mockImplementation(async mode => {
        const tx = await open(mode);
        const txRun = tx.execute.bind(tx);
        tx.execute = (statement => {
          statements++;
          return txRun(statement);
        }) as typeof tx.execute;
        return tx;
      });
      const proto = Object.getPrototypeOf(importers) as typeof importers;
      const listNodes = proto.listNodes;
      const marker = vi
        .spyOn(proto, 'listNodes')
        .mockImplementation(function (this: typeof importers, bindingId, options) {
          if (options?.unsettled && settleFrom === null) settleFrom = statements;
          return listNodes.call(this, bindingId, options);
        });
      try {
        const receipt = await host.flush({
          runId: started.runId,
          generation: started.generation,
          seq: ++seq,
          digest: await knowledgeImporterFlushDigest({ ops }),
          ops,
        });
        return { receipt, settle: statements - (settleFrom ?? statements) };
      } finally {
        marker.mockRestore();
        execute.mockRestore();
        batch.mockRestore();
        transaction.mockRestore();
      }
    };
    try {
      await flush([{ op: 'upsert', item: { sourceId: 'root', title: 'Root', body: 'root' } }]);
      for (const n of [5, 20, 40]) {
        const parent = `p${n}`;
        // Children first, each linking its parent and the sibling before it: they wait under the folder.
        await flush(
          Array.from({ length: n }, (_, i) => ({
            op: 'upsert' as const,
            item: {
              sourceId: `${parent}-${String(i).padStart(2, '0')}`,
              title: `${parent} child ${i}`,
              body: `child ${i}`,
              parent,
              links: [
                { sourceId: parent },
                ...(i ? [{ sourceId: `${parent}-${String(i - 1).padStart(2, '0')}` }] : []),
              ],
            },
          })),
        );
        const arrived = await flush([{ op: 'upsert', item: { sourceId: parent, title: parent, body: parent } }]);
        expect(arrived.receipt).toMatchObject({ created: 1, moved: n, refused: [], pending: false });
        expect(arrived.receipt).not.toHaveProperty('fallback');
        expect(arrived.settle).toBeLessThanOrEqual(60 + 3 * n);
      }
    } finally {
      settleClient.close();
    }
  });
  it('saves 5, 20 or 40 pages by path in at most 60 statements, folders and takeovers included, with no settle moves', async () => {
    const pathClient = createClient({ url: `file:${join(dir, 'path.db')}` });
    try {
      const flush = await measuredRun(pathClient, 'path-statements');
      await flush([{ op: 'upsert', item: { sourceId: 'root', title: 'Root', body: 'root', path: ['root'] } }]);
      for (const n of [5, 20, 40]) {
        for (const childrenFirst of [false, true]) {
          const tag = `${childrenFirst ? 'k' : 'p'}${n}`;
          const created = await flush(byPath(n, tag, { childrenFirst }));
          expect(created.receipt).toMatchObject({ refused: [], moved: 0, pending: false });
          expect(created.receipt).not.toHaveProperty('fallback');
          expect(created.save).toBeLessThanOrEqual(60);
          expect(created.settle).toBeLessThanOrEqual(60);
          const edited = await flush(byPath(n, tag, { body: 'edited', childrenFirst }));
          expect(edited.receipt).toMatchObject({ updated: n, refused: [], moved: 0, pending: false });
          expect(edited.receipt).not.toHaveProperty('fallback');
          expect(edited.save).toBeLessThanOrEqual(60);
          expect(edited.settle).toBeLessThanOrEqual(60);
        }
      }
    } finally {
      pathClient.close();
    }
  });
  it('takes back 5, 20 or 40 of its own pages in one history read, and keeps text whose history is missing', async () => {
    const ownClient = createClient({ url: `file:${join(dir, 'own.db')}` });
    try {
      const flush = await measuredRun(ownClient, 'own-statements');
      await flush([{ op: 'upsert', item: { sourceId: 'root', title: 'Root', body: 'root', path: ['root'] } }]);
      const keptNotes = async () =>
        Number((await ownClient.execute('SELECT COUNT(*) AS n FROM mastra_knowledge_notes')).rows[0]!.n);
      const saves: number[] = [];
      for (const n of [5, 20, 40]) {
        await flush(byPath(n, `own${n}`));
        await ownClient.execute(`DELETE FROM mastra_knowledge_importer_nodes WHERE sourceId LIKE 'own${n}-%'`);
        const included = await flush(byPath(n, `own${n}`, { body: 'new' }));
        expect(included.receipt).toMatchObject({ updated: n, refused: [], moved: 0, pending: false });
        expect(included.receipt).not.toHaveProperty('fallback');
        saves.push(included.save);
      }
      expect(await keptNotes()).toBe(0);
      expect(Math.max(...saves)).toBeLessThanOrEqual(60);
      expect(saves[2]).toBe(saves[1]);

      await ownClient.execute(`DELETE FROM mastra_knowledge_importer_nodes WHERE sourceId LIKE 'own5-%'`);
      await ownClient.execute('DELETE FROM mastra_knowledge_activity');
      await flush(byPath(5, 'own5', { body: 'newest' }));
      expect(await keptNotes()).toBe(5);
    } finally {
      ownClient.close();
    }
  });
  it('reruns 5, 20 or 40 pages in place by path in at most one statement more than by parent', async () => {
    const pathClient = createClient({ url: `file:${join(dir, 'rerun.db')}` });
    try {
      const flush = await measuredRun(pathClient, 'rerun-statements');
      await flush([{ op: 'upsert', item: { sourceId: 'root', title: 'Root', body: 'root' } }]);
      const counts: Record<string, number> = {};
      for (const n of [5, 20, 40]) {
        for (const [mode, ops] of [
          ['parent', pages(n, `r${n}`)],
          ['path', byPath(n, `q${n}`)],
        ] as const) {
          await flush(ops);
          const rerun = await flush(ops);
          expect(rerun.receipt).toMatchObject({ unchanged: n, refused: [], moved: 0, pending: false });
          expect(rerun.receipt).not.toHaveProperty('fallback');
          counts[`${mode} ${n}`] = rerun.save;
        }
        // By path reads the node of the folder the binding made, which by parent's items name.
        expect(counts[`path ${n}`]).toBeLessThanOrEqual(counts[`parent ${n}`]! + 1);
        // No path, position or note read for a page in place, one gather read and one read of the target
        // page (no second read under a lock LibSQL doesn't take): 23 and 24, where reading them cost 33 and 35.
        expect(counts[`parent ${n}`]).toBeLessThanOrEqual(23);
        expect(counts[`path ${n}`]).toBeLessThanOrEqual(24);
      }
      console.info('in-place rerun save statements', counts);
    } finally {
      pathClient.close();
    }
  });
  it("creates pages named like another binding's heavily linked pages without re-resolving their linkers", async () => {
    const pathClient = createClient({ url: `file:${join(dir, 'namesakes.db')}` });
    try {
      const runs = await measuredRuns(pathClient, 'namesake-statements', ['old', 'new']);
      // An earlier import: 150 pages that each link its first page, as a site's pages link its home.
      const old = await runs('old');
      await old([{ op: 'upsert', item: { sourceId: 'root', title: 'Root', body: 'root' } }]);
      const site = (from: number, n: number): KnowledgeImporterOp[] =>
        Array.from({ length: n }, (_, k) => ({
          op: 'upsert',
          item: {
            sourceId: `p-${from + k}`,
            title: `Page ${from + k}`,
            body: `body ${from + k}`,
            parent: 'root',
            links: from + k ? [{ sourceId: 'p-0' }] : [],
          },
        }));
      for (let from = 0; from < 150; from += 50) await old(site(from, 50));
      // A new import of the same site into its own folder: its pages share the old ones' names.
      const fresh = await runs('new');
      const created = await fresh(
        Array.from({ length: 21 }, (_, i) => ({
          op: 'upsert' as const,
          item: { sourceId: `p-${i}`, title: `Page ${i}`, body: `body ${i}`, path: ['new', `${i}`] },
        })),
      );
      expect(created.receipt).toMatchObject({ created: 22, refused: [], pending: false });
      // Before, the old linkers of "Page 0" passed the batched repair's 100-page cap: the flush fell
      // back to saving op by op and re-resolved them (2,237 statements).
      expect(created.receipt).not.toHaveProperty('fallback');
      // One statement ends waits for a first text, and a run's first flush reports edited pages in another.
      expect(created.save + created.settle).toBeLessThanOrEqual(60 + 2);
    } finally {
      pathClient.close();
    }
  });

  it('renames a page 150 others link to in chunks, without falling back to saving op by op', async () => {
    const pathClient = createClient({ url: `file:${join(dir, 'renamed-linked.db')}` });
    try {
      const flush = await measuredRun(pathClient, 'renamed-linked-statements');
      await flush([{ op: 'upsert', item: { sourceId: 'root', title: 'Root', body: 'root' } }]);
      const site = (from: number, n: number, title = 'Page 0'): KnowledgeImporterOp[] =>
        Array.from({ length: n }, (_, k) => ({
          op: 'upsert',
          item: {
            sourceId: `p-${from + k}`,
            title: from + k ? `Page ${from + k}` : title,
            body: `body ${from + k}`,
            parent: 'root',
            links: from + k ? [{ sourceId: 'p-0' }] : [],
          },
        }));
      for (let from = 0; from < 150; from += 50) await flush(site(from, 50));
      const renamed = await flush(site(0, 1, 'Home'));
      expect(renamed.receipt).toMatchObject({ updated: 1, refused: [], pending: false });
      // Before, its 149 linkers passed the batched repair's 100-page cap and the flush fell back.
      expect(renamed.receipt).not.toHaveProperty('fallback');
      expect(renamed.save + renamed.settle).toBeLessThanOrEqual(61 + 2);
    } finally {
      pathClient.close();
    }
  });
});
