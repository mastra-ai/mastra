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
import { KnowledgePG } from './index';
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
    importers: ['a', 'b'].map(id => new Notes({ id, target: `${scope}#${id}` })),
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
