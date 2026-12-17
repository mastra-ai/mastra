import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createClient } from '@libsql/client';
import { Knowledge, knowledgeMemoryScopes } from '@mastra/core/knowledge';
import { afterAll, expect, it } from 'vitest';

import { LibSQLStore } from '../../index';

const dir = mkdtempSync(join(tmpdir(), 'knowledge-importer-node-columns-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const open = (url: string, id: string) =>
  new Knowledge({ storage: new LibSQLStore({ id, url }), scopes: knowledgeMemoryScopes() }).getStorage();

it('adds the template, fingerprint and body hash columns to an importer node table from before them', async () => {
  const url = `file:${join(dir, 'upgrade.db')}`;
  await open(url, 'old');
  // Back to the shape before item templates and fingerprints.
  const raw = createClient({ url });
  await raw.execute('ALTER TABLE mastra_knowledge_importer_nodes DROP COLUMN template');
  await raw.execute('ALTER TABLE mastra_knowledge_importer_nodes DROP COLUMN fingerprint');
  await raw.execute('ALTER TABLE mastra_knowledge_importer_nodes DROP COLUMN bodyHash');
  raw.close();

  const storage = await open(url, 'new');
  await open(url, 'again');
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
