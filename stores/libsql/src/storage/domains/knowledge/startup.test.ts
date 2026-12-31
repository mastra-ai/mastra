import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createClient } from '@libsql/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { resolveClient } from '../../db';
import type { SqliteClient } from '../../db/client';
import { KnowledgeLibSQL } from './index';

let dir: string;
let first: ReturnType<typeof createClient>;
let second: SqliteClient;

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'knowledge-open-'));
  const url = `file:${join(dir, 'pages.db')}`;
  first = createClient({ url, timeout: 25 });
  second = createClient({ url, timeout: 25 });
  const store = new KnowledgeLibSQL({ client: first });
  await store.init();
  await store.importers!.init();
});

afterEach(() => {
  first.close();
  second.close();
  rmSync(dir, { recursive: true, force: true });
});

it('opens current Knowledge tables while another connection holds the writer lock', async () => {
  const writer = await first.transaction('write');
  try {
    const store = new KnowledgeLibSQL({ client: second, maxRetries: 1, initialBackoffMs: 1 });
    await store.init();
    await store.importers!.init();
  } finally {
    await writer.rollback();
  }
});

it.each(['pages', 'importers'])('only reads when reopening current %s', async domain => {
  const store = new KnowledgeLibSQL({ client: second });
  const transaction = vi.spyOn(second, 'transaction');
  const execute = vi.spyOn(second, 'execute');
  await (domain === 'pages' ? store : store.importers!).init();
  expect(transaction).not.toHaveBeenCalled();
  for (const [statement] of execute.mock.calls) {
    expect(typeof statement === 'string' ? statement : statement.sql).toMatch(/^\s*SELECT\b/i);
  }
});

it('upgrades older page and importer columns when two stores open together', async () => {
  await first.execute('ALTER TABLE mastra_knowledge_notes DROP COLUMN noteRecord');
  await first.execute('ALTER TABLE mastra_knowledge_importer_nodes DROP COLUMN bodyHash');
  const url = `file:${join(dir, 'pages.db')}`;
  const clients = [resolveClient({ url }), resolveClient({ url })];
  try {
    await Promise.all(
      clients.map(async client => {
        const store = new KnowledgeLibSQL({ client });
        await store.init();
        await store.importers!.init();
        await client.execute('SELECT noteRecord FROM mastra_knowledge_notes');
        await client.execute('SELECT bodyHash FROM mastra_knowledge_importer_nodes');
      }),
    );
  } finally {
    for (const client of clients) await client.close();
  }
});

it.each([
  [
    'guard',
    'DELETE FROM mastra_knowledge_importer_writer_guard',
    'SELECT id FROM mastra_knowledge_importer_writer_guard WHERE id = 1',
  ],
  [
    'pin audience',
    `INSERT INTO mastra_knowledge_pins (id,pageId,audience,createdBy,createdAt,updatedAt) VALUES ('p','page','["org:a"]','host','now','now')`,
    `SELECT pinId FROM mastra_knowledge_pin_audiences WHERE audience='org:a' AND pinId='p'`,
  ],
  [
    'activity incarnation',
    'UPDATE mastra_knowledge_access_state SET activityIncarnation = NULL',
    'SELECT id FROM mastra_knowledge_access_state WHERE activityIncarnation IS NOT NULL',
  ],
  [
    'retired index',
    'CREATE INDEX idx_kpages_key ON mastra_knowledge_pages(id)',
    `SELECT 1 WHERE NOT EXISTS (SELECT 1 FROM sqlite_master WHERE name='idx_kpages_key')`,
  ],
])('repairs %s even at the current schema version', async (_, damage, check) => {
  await first.execute(damage);
  expect((await first.execute(check)).rows).toHaveLength(0);
  const store = new KnowledgeLibSQL({ client: second });
  await store.init();
  await store.importers!.init();
  expect((await second.execute(check)).rows).toHaveLength(1);
});
