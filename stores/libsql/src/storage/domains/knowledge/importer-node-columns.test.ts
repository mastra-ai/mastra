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

it('writes and reads importer nodes when init is disabled and the node table predates the body hash', async () => {
  const url = `file:${join(dir, 'init-disabled.db')}`;
  await open(url, 'provision');
  // The shape before body hashes; with init disabled nothing adds the column back.
  const raw = createClient({ url });
  await raw.execute('ALTER TABLE mastra_knowledge_importer_nodes DROP COLUMN bodyHash');
  raw.close();

  const storage = new LibSQLStore({ id: 'init-disabled', url, disableInit: true });
  try {
    const importers = (await storage.getStore('knowledge'))!.importers!;
    await importers.registerBinding({ id: 'b2', importer: 'notes', target: 'org:acme#notes' });
    const node = {
      bindingId: 'b2',
      parentSourceId: null,
      kind: null,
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
    };
    await importers.saveNode({ ...node, sourceId: 'a', pageId: 'page-a' });
    await importers.writeNodes({ deletes: [], saves: [{ ...node, sourceId: 'b', pageId: 'page-b' }] });
    // Without the column the hash is not kept, so edits read as unknown rather than failing the write.
    for (const sourceId of ['a', 'b']) {
      expect(await importers.getNode('b2', sourceId)).toMatchObject({
        template: 't',
        fingerprint: 'v1',
        bodyHash: null,
      });
    }
  } finally {
    await storage.close?.();
  }
});
