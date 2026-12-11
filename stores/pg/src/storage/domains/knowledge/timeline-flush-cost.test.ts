import { Knowledge, KnowledgeImporter, knowledgeImporterFlushDigest } from '@mastra/core/knowledge';
import type { KnowledgeImporterContext, KnowledgeImporterOp } from '@mastra/core/knowledge';
import { Client, Pool } from 'pg';
import { afterAll, describe, expect, it, vi } from 'vitest';

import { PostgresStore } from '../../index';
import { connectionString as defaultConnectionString } from '../../test-utils';

vi.setConfig({ testTimeout: 120_000, hookTimeout: 60_000 });

const connectionString = process.env.KNOWLEDGE_PG_URL ?? defaultConnectionString;
const schemaName = 'knowledge_timeline_flush_cost_test';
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

// Each structural transaction adds one query for the per-instance structural lock key.

describe('timeline placement flush cost', () => {
  it('places any number of timeline children in a flush at constant statement cost', async () => {
    await pool.query(`DROP SCHEMA IF EXISTS ${schemaName} CASCADE`);
    await pool.query(`CREATE SCHEMA ${schemaName}`);
    const knowledge = new Knowledge({
      scopes: { 'docs:$orgId': {} },
      storage: new PostgresStore({ id: 'probe', pool, schemaName, transactionTimeoutHeadroomMs: 1_000 }),
      importers: [new Notes({ id: 'b1', target: 'docs:acme#site' })],
    });
    const host = knowledge.importers!.host;
    const started = await host.startRun('b1');
    if (started.status !== 'started') throw new Error('x');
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
    await flush([{ op: 'upsert', item: { sourceId: 'ch', title: 'Ch', body: '', sequence: { orderBy: 'timeline' } } }]);
    const costs: number[] = [];
    for (const n of [5, 40]) {
      const ops: KnowledgeImporterOp[] = Array.from({ length: n }, (_, i) => ({
        op: 'upsert',
        item: {
          sourceId: `t${n}-${i}`,
          title: `t${i}`,
          body: 'b',
          parent: 'ch',
          occurredAt: `2024-01-01T00:00:${String(i % 60).padStart(2, '0')}.000Z`,
        },
      }));
      const r = await flush(ops);
      const e = await flush(ops.map(o => (o.op === 'upsert' ? { ...o, item: { ...o.item, body: 'edited' } } : o)));
      expect(r.receipt.created).toBe(n);
      expect(e.receipt.updated).toBe(n);
      costs.push(r.statements);
    }
    // Five pages or forty, one flush places them all: the cost doesn't grow with the batch.
    expect(costs[1]! - costs[0]!).toBeLessThanOrEqual(2);
  });
});
