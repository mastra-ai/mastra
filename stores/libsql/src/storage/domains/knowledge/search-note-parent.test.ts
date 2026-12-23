import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createClient } from '@libsql/client';
import type { Client, InStatement } from '@libsql/client';
import { afterAll, expect, it } from 'vitest';

import { KnowledgeLibSQL } from './index';

const dir = mkdtempSync(join(tmpdir(), 'knowledge-search-note-parent-'));
const client = createClient({ url: `file:${join(dir, 'knowledge.db')}` });
const provenance = { author: 'alex' };

/** Runs `between` once, right after the ranked note query and before anything reads the note's parent. */
let between: (() => Promise<void>) | undefined;
const watched = new Proxy(client, {
  get(target, key) {
    if (key === 'execute') {
      return async (statement: InStatement) => {
        const result = await target.execute(statement);
        const sql = typeof statement === 'string' ? statement : statement.sql;
        if (between && sql.includes('AS searchScore') && sql.includes('FROM "mastra_knowledge_notes" n')) {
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
}) as Client;
const store = new KnowledgeLibSQL({ client: watched });

afterAll(() => {
  client.close();
  rmSync(dir, { recursive: true, force: true });
});

it('does not return a note with a parent page that left the reader scopes during the search (r506)', async () => {
  await store.init();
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
    await client.execute({
      sql: 'UPDATE "mastra_knowledge_pages" SET scopeId = ? WHERE id = ?',
      args: [secret.id, page.id],
    });
  };
  const hits = await store.searchPages({
    query: 'kubectl',
    read: { addresses: ['org:acme'], prefixes: [], children: [] },
  });
  expect(between).toBeUndefined();
  expect(hits).toEqual([]);
});

it('does not return a note with a parent page that left the searched scopes during the search (r506)', async () => {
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
    await client.execute({
      sql: 'UPDATE "mastra_knowledge_pages" SET scopeId = ? WHERE id = ?',
      args: [other.id, page.id],
    });
  };
  const hits = await store.searchPages({
    query: 'pagerduty',
    scopeIds: [team.id],
    read: { addresses: ['team:a', 'team:b'], prefixes: [], children: [] },
  });
  expect(between).toBeUndefined();
  expect(hits).toEqual([]);
});
