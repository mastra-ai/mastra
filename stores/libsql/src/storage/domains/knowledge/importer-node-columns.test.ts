import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createClient } from '@libsql/client';
import { Knowledge, knowledgeMemoryScopes } from '@mastra/core/knowledge';
import { afterAll, expect, it } from 'vitest';

import { LibSQLStore } from '../../index';
import { LibSQLKnowledgeImporters } from './importers';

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

it('checks the node columns again after an init whose transaction rolled back', async () => {
  const url = `file:${join(dir, 'rolled-back-init.db')}`;
  await open(url, 'provision');
  const raw = createClient({ url });
  await raw.execute('ALTER TABLE mastra_knowledge_importer_nodes DROP COLUMN bodyHash');
  try {
    const provisioned = { importerNodeColumns: false };
    const rolledBack = new LibSQLKnowledgeImporters({
      read: raw,
      provisioned,
      transaction: async operation => {
        const tx = await raw.transaction('write');
        try {
          await operation(tx);
          await tx.rollback();
        } finally {
          tx.close();
        }
        throw new Error('the enclosing transaction rolled back');
      },
    });
    await expect(rolledBack.init()).rejects.toThrow('rolled back');
    expect(provisioned.importerNodeColumns).toBe(false);

    // A writer sharing the flag still finds the column missing and writes without it.
    const importers = new LibSQLKnowledgeImporters({
      read: raw,
      provisioned,
      transaction: async operation => {
        const tx = await raw.transaction('write');
        try {
          const result = await operation(tx);
          await tx.commit();
          return result;
        } finally {
          tx.close();
        }
      },
    });
    await importers.registerBinding({ id: 'b3', importer: 'notes', target: 'org:acme#notes' });
    await importers.saveNode({
      bindingId: 'b3',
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
    expect(await importers.getNode('b3', 'a')).toMatchObject({ fingerprint: 'v1', bodyHash: null });
  } finally {
    raw.close();
  }
});

it('leaves the shared node column flag unset when a transaction view adds the columns and the outer transaction rolls back', async () => {
  const url = `file:${join(dir, 'view-rollback.db')}`;
  await open(url, 'provision');
  const raw = createClient({ url });
  await raw.execute('ALTER TABLE mastra_knowledge_importer_nodes DROP COLUMN bodyHash');
  raw.close();

  const storage = new LibSQLStore({ id: 'view-rollback', url, disableInit: true });
  try {
    const knowledge = (await storage.getStore('knowledge'))!;
    const node = {
      bindingId: 'b4',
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
    // Both cache assignments run inside the view: init adds the column, and a write then reads it back.
    await expect(
      knowledge.transaction(async view => {
        await view.importers!.init();
        await view.importers!.registerBinding({ id: 'b4', importer: 'notes', target: 'org:acme#notes' });
        await view.importers!.saveNode({ ...node, sourceId: 'a', pageId: 'page-a' });
        throw new Error('roll the outer transaction back');
      }),
    ).rejects.toThrow('roll the outer transaction back');

    // The column is gone again, and writes outside the view still check for it.
    await knowledge.importers!.registerBinding({ id: 'b4', importer: 'notes', target: 'org:acme#notes' });
    await knowledge.importers!.saveNode({ ...node, sourceId: 'b', pageId: 'page-b' });
    expect(await knowledge.importers!.getNode('b4', 'b')).toMatchObject({ fingerprint: 'v1', bodyHash: null });
  } finally {
    await storage.close?.();
  }
});
