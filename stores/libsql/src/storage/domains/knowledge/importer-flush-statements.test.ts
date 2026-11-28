import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createClient } from '@libsql/client';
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

describe('importer flush statements (LibSQL)', () => {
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
});
