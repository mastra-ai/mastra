import { createPool } from 'mysql2/promise';
import type { Pool } from 'mysql2/promise';
import { afterAll, expect, it, vi } from 'vitest';

import { StoreOperationsMySQL } from '../operations';
import { KnowledgeMySQL } from './index';

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const database = process.env.MYSQL_DB || 'mastra';
const pool = createPool({
  host: process.env.MYSQL_HOST || 'localhost',
  port: Number(process.env.MYSQL_PORT) || 3306,
  user: process.env.MYSQL_USER || 'mastra',
  password: process.env.MYSQL_PASSWORD || 'mastra',
  allowPublicKeyRetrieval: true,
  database,
  connectionLimit: 10,
});
afterAll(() => pool.end());

/** Runs `between` once, right after the ranked note query and before anything reads the note's parent. */
let between: (() => Promise<void>) | undefined;
const watched = new Proxy(pool, {
  get(target, key) {
    if (key === 'query') {
      return async (sql: string, args: unknown[]) => {
        const result = await target.query(sql, args);
        if (between && sql.includes('AS searchScore') && sql.includes('FROM `mastra_knowledge_notes` n')) {
          const run = between;
          between = undefined;
          await run();
        }
        return result;
      };
    }
    const value = Reflect.get(target, key) as unknown;
    return typeof value === 'function' ? value.bind(target) : value;
  },
}) as Pool;
const store = new KnowledgeMySQL({ pool: watched, operations: new StoreOperationsMySQL({ pool, database }) });
const provenance = { author: 'alex' };

it('does not return a note with a parent page that left the reader scopes during the search (r506)', async () => {
  await store.dangerouslyReset();
  const { scope: acme } = await store.materializeScope({
    address: 'org:acme',
    declaration: 'org:$orgId',
    name: 'Acme',
    provenance,
  });
  const { scope: secret } = await store.materializeScope({
    address: 'org:secret',
    declaration: 'org:$orgId',
    name: 'Secret',
    provenance,
  });
  const page = await store.createPage({ parentId: acme.id, name: 'Runbook', body: 'Private details', provenance });
  await store.addNote({ pageId: page.id, text: 'kubectl access', stampScopeIds: [acme.id], mentions: [], provenance });

  // A concurrent writer moves the page to a scope the reader can't read, between the two reads.
  between = async () => {
    await pool.query('UPDATE `mastra_knowledge_pages` SET scopeId = ? WHERE id = ?', [secret.id, page.id]);
  };
  const hits = await store.searchPages({
    query: 'kubectl',
    read: { addresses: ['org:acme'], prefixes: [], children: [] },
  });
  expect(between).toBeUndefined();
  expect(hits).toEqual([]);
});

it('does not return a note with a parent page that left the searched scopes during the search (r506)', async () => {
  await store.dangerouslyReset();
  const { scope: team } = await store.materializeScope({
    address: 'team:a',
    declaration: 'team:$teamId',
    name: 'A',
    provenance,
  });
  const { scope: other } = await store.materializeScope({
    address: 'team:b',
    declaration: 'team:$teamId',
    name: 'B',
    provenance,
  });
  const page = await store.createPage({ parentId: team.id, name: 'Handbook', body: 'Team B details', provenance });
  await store.addNote({ pageId: page.id, text: 'pagerduty rota', stampScopeIds: [team.id], mentions: [], provenance });

  // The page moves to another scope the reader can read, but that the search did not ask for.
  between = async () => {
    await pool.query('UPDATE `mastra_knowledge_pages` SET scopeId = ? WHERE id = ?', [other.id, page.id]);
  };
  const hits = await store.searchPages({
    query: 'pagerduty',
    scopeIds: [team.id],
    read: { addresses: ['team:a', 'team:b'], prefixes: [], children: [] },
  });
  expect(between).toBeUndefined();
  expect(hits).toEqual([]);
});
