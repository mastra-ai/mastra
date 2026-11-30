import { Knowledge, KnowledgeImporter, knowledgeImporterFlushDigest } from '@mastra/core/knowledge';
import type { KnowledgeImporterContext, KnowledgeImporterOp } from '@mastra/core/knowledge';
import { Client, Pool } from 'pg';
import { afterAll, describe, expect, it, vi } from 'vitest';

import { PostgresStore } from '../../index';
import { connectionString as defaultConnectionString } from '../../test-utils';

vi.setConfig({ testTimeout: 120_000, hookTimeout: 60_000 });

const connectionString = process.env.KNOWLEDGE_PG_URL ?? defaultConnectionString;
const schemaName = 'knowledge_importer_flush_statements_test';
const pool = new Pool({ connectionString });
afterAll(async () => {
  await pool.query(`DROP SCHEMA IF EXISTS ${schemaName} CASCADE`);
  await pool.end();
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

describe('importer flush statements (PostgreSQL, as Platform runs it)', () => {
  it('saves 5, 20 or 40 pages in at most 60 statements, settle slice included', async () => {
    await pool.query(`DROP SCHEMA IF EXISTS ${schemaName} CASCADE`);
    await pool.query(`CREATE SCHEMA ${schemaName}`);
    const knowledge = new Knowledge({
      scopes: { 'docs:$orgId': {} },
      storage: new PostgresStore({ id: 'flush-statements', pool, schemaName, transactionTimeoutHeadroomMs: 1_000 }),
      importers: [new Notes({ id: 'b1', target: 'docs:acme#site' })],
    });
    const host = knowledge.importers!.host;
    const started = await host.startRun('b1');
    if (started.status !== 'started') throw new Error('run did not start');
    let seq = 0;
    const flush = async (ops: KnowledgeImporterOp[]) => {
      const query = vi.spyOn(Client.prototype, 'query');
      try {
        const receipt = await host.flush({
          runId: started.runId,
          generation: started.generation,
          seq: ++seq,
          digest: await knowledgeImporterFlushDigest({ ops }),
          ops,
        });
        return { receipt, statements: query.mock.calls.length };
      } finally {
        query.mockRestore();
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

  it('writes 200 or 500 sequence items with two sink reads beside the bulk statements', async () => {
    await pool.query(`DROP SCHEMA IF EXISTS ${schemaName} CASCADE`);
    await pool.query(`CREATE SCHEMA ${schemaName}`);
    const knowledge = new Knowledge({
      scopes: { 'docs:$orgId': {} },
      storage: new PostgresStore({ id: 'sequence-statements', pool, schemaName, transactionTimeoutHeadroomMs: 1_000 }),
      importers: [new Notes({ id: 'b1', target: 'docs:acme#site' })],
    });
    const host = knowledge.importers!.host;
    const started = await host.startRun('b1');
    if (started.status !== 'started') throw new Error('run did not start');
    let seq = 0;
    const flush = async (ops: KnowledgeImporterOp[]) => {
      const query = vi.spyOn(Client.prototype, 'query');
      try {
        const receipt = await host.flush({
          runId: started.runId,
          generation: started.generation,
          seq: ++seq,
          digest: await knowledgeImporterFlushDigest({ ops }),
          ops,
        });
        return { receipt, statements: query.mock.calls.length };
      } finally {
        query.mockRestore();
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
    await flush([{ op: 'upsert', item: { sourceId: 'feed', title: 'Feed', body: '', sequence: {} } }]);
    // The same flush with no items is the host's own cost; the items add only the sequence phase.
    const baseline = (await flush([])).statements;
    // Per sequence the sink adds one node read and one sequence read to the store's bulk upsert,
    // which sequence-batch-writes.test.ts pins at 5 statements for 200 items and 11 for 500; inside
    // the flush's transaction that upsert is a savepoint, which adds SAVEPOINT and RELEASE; holding late
    // replies adds one read of the items waiting on the roots it wrote, one statement at any size.
    for (const [n, store] of [
      [200, 5],
      [500, 11],
    ] as const) {
      const written = await flush(items(n, `m${n}`));
      expect(written.receipt).toMatchObject({ refused: [], items: { created: n, refused: 0 } });
      expect(written.statements - baseline).toBe(2 + 2 + 1 + store);
    }
  });

  it('settles 5, 20 or 40 children whose parent arrives later in at most 60 statements plus one a move', async () => {
    await pool.query(`DROP SCHEMA IF EXISTS ${schemaName} CASCADE`);
    await pool.query(`CREATE SCHEMA ${schemaName}`);
    const storage = new PostgresStore({
      id: 'settle-statements',
      pool,
      schemaName,
      transactionTimeoutHeadroomMs: 1_000,
    });
    const knowledge = new Knowledge({
      scopes: { 'docs:$orgId': {} },
      storage,
      importers: [new Notes({ id: 'b1', target: 'docs:acme#site' })],
    });
    const host = knowledge.importers!.host;
    const started = await host.startRun('b1');
    if (started.status !== 'started') throw new Error('run did not start');
    const importers = (await knowledge.getStorage()).importers!;
    let seq = 0;
    // Statements from the slice's first read of unsettled nodes to the end of the request.
    const flush = async (ops: KnowledgeImporterOp[]) => {
      const query = vi.spyOn(Client.prototype, 'query');
      let settleFrom: number | null = null;
      const proto = Object.getPrototypeOf(importers) as typeof importers;
      const listNodes = proto.listNodes;
      const spy = vi
        .spyOn(proto, 'listNodes')
        .mockImplementation(function (this: typeof importers, bindingId, options) {
          if (options?.unsettled && settleFrom === null) settleFrom = query.mock.calls.length;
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
        return { receipt, settle: query.mock.calls.length - (settleFrom ?? query.mock.calls.length) };
      } finally {
        spy.mockRestore();
        query.mockRestore();
      }
    };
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
            links: [{ sourceId: parent }, ...(i ? [{ sourceId: `${parent}-${String(i - 1).padStart(2, '0')}` }] : [])],
          },
        })),
      );
      const arrived = await flush([{ op: 'upsert', item: { sourceId: parent, title: parent, body: parent } }]);
      expect(arrived.receipt).toMatchObject({ created: 1, moved: n, refused: [], pending: false });
      expect(arrived.receipt).not.toHaveProperty('fallback');
      expect(arrived.settle).toBeLessThanOrEqual(60 + n);
    }
  });
});
