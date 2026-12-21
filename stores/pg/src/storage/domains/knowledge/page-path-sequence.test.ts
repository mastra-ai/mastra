import { Knowledge, knowledgeMemoryScopes } from '@mastra/core/knowledge';
import { Pool } from 'pg';
import { afterAll, describe, expect, it, vi } from 'vitest';

import { PostgresStore } from '../../index';
import { connectionString as defaultConnectionString } from '../../test-utils';

import { PgKnowledgeSequences } from './sequences';

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const pool = new Pool({ connectionString: process.env.KNOWLEDGE_PG_URL ?? defaultConnectionString });
const schemaName = `knowledge_page_path_sequence_${process.pid}`;
afterAll(async () => {
  await pool.query(`DROP SCHEMA IF EXISTS "${schemaName}" CASCADE`);
  await pool.end();
});

describe('knowledge_page create with a path in name and a sequence, on Postgres', () => {
  it('marks the leaf of a new path a sequence, the parents plain, and a refused mark writes nothing', async () => {
    await pool.query(`DROP SCHEMA IF EXISTS "${schemaName}" CASCADE`);
    await pool.query(`CREATE SCHEMA "${schemaName}"`);
    const knowledge = new Knowledge({
      storage: new PostgresStore({ id: 'page-path-sequence', pool, schemaName }),
      tools: true,
      scopes: knowledgeMemoryScopes(),
    });
    const tools = knowledge.createTools({ principals: ['org:acme'] });
    const create = (name: string) =>
      tools.knowledge_page!.execute!(
        { op: 'write', scope: 'org:acme', name, sequence: { orderBy: 'position' } } as never,
        {} as never,
      ) as Promise<any>;
    const store = await knowledge.getStorage();

    const spy = vi
      .spyOn(PgKnowledgeSequences.prototype, 'markSequence')
      .mockRejectedValueOnce(new Error('store refused the mark'));
    await expect(create('a/b/c')).rejects.toThrow('store refused the mark');
    spy.mockRestore();
    const [scope] = await store.getScopesByAddress(['org:acme']);
    expect((await store.listChildPages({ parentId: scope!.id, read: 'all' })).pages).toEqual([]);

    const made = await create('a/b/c');
    expect(made.page.ref).toBe('org:acme#a/b/c');
    expect(await store.sequences!.getSequence({ pageId: made.page.id })).toMatchObject({ orderBy: 'position' });
    for (const path of [['a'], ['a', 'b']]) {
      const parent = await store.getPageByPath({ scopeId: scope!.id, path, read: 'all' });
      expect(parent).toBeTruthy();
      expect(await store.sequences!.getSequence({ pageId: parent!.id })).toBeNull();
    }
  });
});
