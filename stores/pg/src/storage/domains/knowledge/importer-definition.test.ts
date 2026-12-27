import {
  Knowledge,
  KnowledgeImporter,
  knowledgeImporterFlushDigest,
  validateKnowledgePageRecord,
} from '@mastra/core/knowledge';
import type { KnowledgeImporterContext, KnowledgeImporterOp } from '@mastra/core/knowledge';
import { Pool } from 'pg';
import { afterAll, expect, it, vi } from 'vitest';

import { PostgresStore } from '../../index';
import { connectionString as defaultConnectionString } from '../../test-utils';

import { PgKnowledgeImporters } from './importers';
import { KnowledgePG, pgKnowledgeTransactionClient } from './index';
vi.setConfig({ testTimeout: 120_000, hookTimeout: 60_000 });

const connectionString = process.env.KNOWLEDGE_PG_URL ?? defaultConnectionString;
const schemaName = 'knowledge_importer_definition_test';
const pool = new Pool({ connectionString });
afterAll(async () => {
  await pool.query(`DROP SCHEMA IF EXISTS ${schemaName} CASCADE`);
  await pool.end();
});

class Notes extends KnowledgeImporter({ id: 'notes', label: 'Notes' }) {
  async import(_: KnowledgeImporterContext<Record<string, never>, never>) {}
}

const storage = new PostgresStore({ id: 'definitions', pool, schemaName });
const scope = 'docs:acme';
function knowledge(revision: string, property: 'number' | 'string') {
  return new Knowledge({
    storage,
    scopes: { 'docs:$orgId': {} },
    propertySchemas: {
      records: {
        revision,
        strict: true,
        types: {
          entry: { sensitive: true, propertiesSchema: { type: 'object', properties: { count: { type: property } } } },
        },
      },
    },
    importers: ['a', 'b', 'c', 'd'].map(id => new Notes({ id, target: `${scope}#${id}` })),
  });
}
async function start(kb: Knowledge, id: string) {
  const host = kb.importers!.host;
  const run = await host.startRun(id);
  if (run.status !== 'started') throw new Error('Expected a running import');
  return async (seq: number, count: number | string) => {
    const ops: KnowledgeImporterOp[] = [
      {
        op: 'upsert',
        item: {
          sourceId: 'ticket',
          title: 'Ticket',
          body: String(count),
          schema: 'records',
          type: 'entry',
          properties: { count },
        },
      },
    ];
    return host.flush({
      runId: run.runId,
      generation: run.generation,
      seq,
      ops,
      digest: await knowledgeImporterFlushDigest({ ops }),
    });
  };
}
it('keeps failed definitions out of historical validation and reuses committed definitions', async () => {
  const initial = knowledge('v1', 'number');
  const { page: current } = await initial.upsertPage({
    scope,
    path: 'prior',
    name: 'Prior',
    schema: 'records',
    type: 'entry',
    properties: { count: 1 },
  });
  const store = await initial.getStorage();
  const alternate = knowledge('v1', 'string');
  const flush = await start(alternate, 'a');
  const fail = vi
    .spyOn(PgKnowledgeImporters.prototype, 'recordFlush')
    .mockRejectedValueOnce(new Error('receipt failed'));
  try {
    await expect(flush(1, 'text')).rejects.toThrow();
  } finally {
    fail.mockRestore();
  }
  expect(await store.listSchemaDefinitions!({ name: 'records' })).toHaveLength(1);
  await expect(
    validateKnowledgePageRecord({
      storage: store,
      propertySchemas: { records: { strict: true, revision: 'v2', types: { entry: { label: 'Entry' } } } },
      current,
      expectedVersion: current.version,
      input: { properties: { count: 'text' } },
    }),
  ).rejects.toThrow(/count/);
  const second = await start(alternate, 'b');
  const receipts = await Promise.all([flush(1, 'text'), second(1, 'other')]);
  for (const receipt of receipts) expect(receipt).toMatchObject({ created: 1, refused: [] });
  expect(await store.listSchemaDefinitions!({ name: 'records' })).toHaveLength(2);
  const save = vi.spyOn(KnowledgePG.prototype, 'saveSchemaDefinition');
  try {
    expect(await flush(2, 'changed')).toMatchObject({ updated: 1, refused: [] });
    expect(save).not.toHaveBeenCalled();
  } finally {
    save.mockRestore();
  }
});

it('restarts late discovery once, locking before pages, and records a single receipt', async () => {
  const kb = knowledge('v3', 'number');
  const flush = await start(kb, 'c');
  // Simulate a definition that was present at preflight but not at the actual write.
  const hint = vi
    .spyOn(KnowledgePG.prototype, 'getSchemaDefinition')
    .mockResolvedValueOnce({ types: { entry: { label: 'Entry' } } });
  const receipt = vi.spyOn(PgKnowledgeImporters.prototype, 'recordFlush');
  const structure = vi.spyOn(KnowledgePG.prototype, 'lockStructure');
  const lock = vi.spyOn(KnowledgePG.prototype, 'lockImportDefinitions');
  try {
    const saved = await flush(1, 3);
    expect(saved).toMatchObject({ created: 1, refused: [] });
    expect(await flush(1, 3)).toEqual(saved);
    expect(receipt).toHaveBeenCalledTimes(1);
    expect(lock).toHaveBeenCalledTimes(1);
    const [at] = lock.mock.invocationCallOrder;
    expect(structure.mock.invocationCallOrder[0]).toBeLessThan(at);
    expect(structure.mock.invocationCallOrder.at(-1)).toBeGreaterThan(at);
  } finally {
    hint.mockRestore();
    receipt.mockRestore();
    structure.mockRestore();
    lock.mockRestore();
  }
});

it('lets an unrelated guarded edit finish during a known-definition flush and serializes first use with scope deletion', async () => {
  const kb = knowledge('v4', 'number');
  const { page } = await kb.upsertPage({ scope, path: 'edit', name: 'Edit' });
  await kb.upsertPage({ scope: 'docs:old', path: 'old', name: 'Old' });
  const store = await kb.getStorage();
  const flush = await start(kb, 'd');
  const edit = (expectedVersion: number) =>
    store.transaction(async tx => {
      const client = pgKnowledgeTransactionClient(tx);
      await client.none(`SET LOCAL lock_timeout='3s'`);
      await client.none(`LOCK TABLE "${schemaName}".mastra_knowledge_schema_definitions IN SHARE MODE`);
      await tx.lockStructure();
      return tx.updatePage({
        id: page.id,
        expectedVersion,
        body: `Version ${expectedVersion}`,
        provenance: { author: 'host:test' },
      });
    });
  const [first, updated] = await Promise.all([
    flush(1, 1),
    edit(page.version),
    kb.deleteScope({ scope: 'docs:old', expectedPages: 2 }),
  ]);
  expect(first).toMatchObject({ created: 1, refused: [] });
  const record = PgKnowledgeImporters.prototype.recordFlush;
  const paused = vi
    .spyOn(PgKnowledgeImporters.prototype, 'recordFlush')
    .mockImplementationOnce(async function (this: PgKnowledgeImporters, input) {
      await edit(updated.version);
      return record.call(this, input);
    });
  try {
    expect(await flush(2, 2)).toMatchObject({ updated: 1, refused: [] });
    expect(paused).toHaveBeenCalledTimes(1);
  } finally {
    paused.mockRestore();
  }
});
