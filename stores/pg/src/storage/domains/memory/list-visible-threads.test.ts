import { MASTRA_THREAD_BRANCH_STATE_METADATA_KEY } from '@mastra/core/memory';
import { describe, expect, it } from 'vitest';
import type { QueryValues } from '../../client';
import { RecordingDbClientBase } from './test-utils';
import { MemoryPG } from './index';

/**
 * Fake client for the thread listing. It answers the thread count and the thread page and records
 * every statement, so a test can assert the generated SQL without a live database.
 */
class ListThreadsClient extends RecordingDbClientBase {
  total = 2;

  override async one<T = any>(query: string, values?: QueryValues): Promise<T> {
    this.queries.push({ query, values });
    return { count: String(this.total) } as T;
  }

  override async manyOrNone<T = any>(query: string, values?: QueryValues): Promise<T[]> {
    this.queries.push({ query, values });
    return [
      {
        id: 'plain',
        resourceId: 'resource-1',
        title: 'plain',
        metadata: null,
        createdAt: '2025-01-01T00:00:00.000Z',
        createdAtZ: '2025-01-01T00:00:00.000Z',
        updatedAt: '2025-01-01T00:00:00.000Z',
        updatedAtZ: '2025-01-01T00:00:00.000Z',
      },
      {
        id: 'ready',
        resourceId: 'resource-1',
        title: 'ready',
        metadata: JSON.stringify({ [MASTRA_THREAD_BRANCH_STATE_METADATA_KEY]: 'ready' }),
        createdAt: '2025-01-01T00:00:00.000Z',
        createdAtZ: '2025-01-01T00:00:00.000Z',
        updatedAt: '2025-01-01T00:00:00.000Z',
        updatedAtZ: '2025-01-01T00:00:00.000Z',
      },
    ] as T[];
  }
}

const pendingBinding = JSON.stringify({ [MASTRA_THREAD_BRANCH_STATE_METADATA_KEY]: 'pending' });
const pendingExclusion = `(metadata IS NULL OR NOT metadata::jsonb @> $`;

// An ordinary finite page is one COUNT plus one SELECT. Excluding the pending rows in those two
// statements is what lets @mastra/memory skip its separate pending-branch read.
describe('MemoryPG list threads without pending branches', () => {
  it('excludes pending branches in the count and the page query', async () => {
    const client = new ListThreadsClient();
    const memory = new MemoryPG({ client });

    const result = await memory.__mastraListThreadsWithoutPendingBranches({
      filter: { resourceId: 'resource-1' },
      page: 0,
      perPage: 5,
    });

    expect(client.queries).toHaveLength(2);
    expect(client.queries[0]!.query).toContain('SELECT COUNT(*)');
    expect(client.queries[1]!.query).toContain('SELECT id, "resourceId", title, metadata');
    for (const recorded of client.queries) {
      expect(recorded.query).toContain(pendingExclusion);
      expect(recorded.values).toContain(pendingBinding);
    }
    expect(result).toMatchObject({ total: 2, page: 0, perPage: 5, hasMore: false });
    expect(result?.threads.map(thread => thread.id)).toEqual(['plain', 'ready']);
    expect(result?.threads.map(thread => thread.metadata)).toEqual([
      null,
      { [MASTRA_THREAD_BRANCH_STATE_METADATA_KEY]: 'ready' },
    ]);
  });

  it('keeps the caller filters, ordering and page alongside the exclusion', async () => {
    const client = new ListThreadsClient();
    const memory = new MemoryPG({ client });

    await memory.__mastraListThreadsWithoutPendingBranches({
      filter: { resourceId: 'resource-1', metadata: { team: 'a' } },
      page: 1,
      perPage: 5,
      orderBy: { field: 'updatedAt', direction: 'ASC' },
    });

    const page = client.queries[1]!;
    expect(page.query).toContain(
      'WHERE "resourceId" = $1 AND metadata::jsonb @> $2::jsonb AND (metadata IS NULL OR NOT metadata::jsonb @> $3::jsonb)',
    );
    expect(page.query).toContain('ORDER BY COALESCE("updatedAtZ", "updatedAt") ASC, "id" ASC LIMIT $4 OFFSET $5');
    expect(page.values).toEqual(['resource-1', JSON.stringify({ team: 'a' }), pendingBinding, 5, 5]);
  });

  it('stops after the count when no thread matches', async () => {
    const client = new ListThreadsClient();
    client.total = 0;
    const memory = new MemoryPG({ client });

    const result = await memory.__mastraListThreadsWithoutPendingBranches({
      filter: { resourceId: 'resource-1' },
      page: 0,
      perPage: 5,
    });

    expect(client.queries).toHaveLength(1);
    expect(result).toMatchObject({ threads: [], total: 0, page: 0, perPage: 5, hasMore: false });
  });

  it('keeps the public listing free of the exclusion', async () => {
    const client = new ListThreadsClient();
    const memory = new MemoryPG({ client });

    const result = await memory.listThreads({ filter: { resourceId: 'resource-1' }, page: 0, perPage: 5 });

    expect(client.queries).toHaveLength(2);
    for (const recorded of client.queries) {
      expect(recorded.query).not.toContain('NOT metadata::jsonb @>');
      expect(recorded.values).not.toContain(pendingBinding);
    }
    expect(result.total).toBe(2);
  });

  it('keeps the pagination and metadata-key validation', async () => {
    const client = new ListThreadsClient();
    const memory = new MemoryPG({ client });

    await expect(
      memory.__mastraListThreadsWithoutPendingBranches({ filter: {}, page: -1, perPage: 5 }),
    ).rejects.toMatchObject({ id: 'MASTRA_STORAGE_PG_LIST_THREADS_INVALID_PAGE' });
    await expect(
      memory.__mastraListThreadsWithoutPendingBranches({ filter: { metadata: { 'bad key': 1 } }, page: 0, perPage: 5 }),
    ).rejects.toMatchObject({ id: 'MASTRA_STORAGE_PG_LIST_THREADS_INVALID_METADATA_KEY' });
    expect(client.queries).toEqual([]);
  });

  it('answers undefined for a subclass so the caller keeps the preflight', async () => {
    class CustomMemoryPG extends MemoryPG {}
    const client = new ListThreadsClient();
    const custom = new CustomMemoryPG({ client });

    await expect(
      custom.__mastraListThreadsWithoutPendingBranches({ filter: { resourceId: 'resource-1' } }),
    ).resolves.toBeUndefined();
    expect(client.queries).toEqual([]);
  });
});
