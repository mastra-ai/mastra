import { Knowledge, knowledgeMemoryScopes } from '@mastra/core/knowledge';
import { Pool } from 'pg';
import { afterAll, expect, it, vi } from 'vitest';

import { PostgresStore } from '../../index';
import { connectionString as defaultConnectionString } from '../../test-utils';

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const pool = new Pool({ connectionString: process.env.KNOWLEDGE_PG_URL ?? defaultConnectionString });
const schemaName = `knowledge_importer_node_columns_${process.pid}`;
afterAll(async () => {
  await pool.query(`DROP SCHEMA IF EXISTS "${schemaName}" CASCADE`);
  await pool.end();
});

const open = (id: string) =>
  new Knowledge({ storage: new PostgresStore({ id, pool, schemaName }), scopes: knowledgeMemoryScopes() }).getStorage();

it('adds the template, fingerprint and body hash columns to an importer node table from before them', async () => {
  await pool.query(`DROP SCHEMA IF EXISTS "${schemaName}" CASCADE`);
  await pool.query(`CREATE SCHEMA "${schemaName}"`);
  await open('old');
  // Back to the shape before item templates and fingerprints.
  await pool.query(`ALTER TABLE "${schemaName}".mastra_knowledge_importer_nodes DROP COLUMN template`);
  await pool.query(`ALTER TABLE "${schemaName}".mastra_knowledge_importer_nodes DROP COLUMN fingerprint`);
  await pool.query(`ALTER TABLE "${schemaName}".mastra_knowledge_importer_nodes DROP COLUMN body_hash`);

  const storage = await open('new');
  await open('again');
  const importers = storage.importers!;
  await importers.registerBinding({ id: 'b1', importer: 'notes', target: 'org:acme#notes' });
  await importers.saveNode({
    bindingId: 'b1',
    sourceId: 'a',
    pageId: 'page-a',
    kind: null,
    parentSourceId: null,
    aliases: [],
    unresolvedLinks: [],
    links: [],
    linkSection: null,
    template: 't',
    fingerprint: 'v1',
    bodyHash: 'h1',
    stub: false,
    adopted: false,
    unsettled: false,
  });
  expect(await importers.getNode('b1', 'a')).toMatchObject({ template: 't', fingerprint: 'v1', bodyHash: 'h1' });
});
