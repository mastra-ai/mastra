import { randomUUID } from 'node:crypto';
import type { MemoryStorage } from '@mastra/core/storage';
import { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PostgresStore } from '../../index';
import { connectionString, TEST_CONFIG } from '../../test-utils';

/**
 * Regression tests for https://github.com/mastra-ai/mastra/issues/32378.
 *
 * Each PostgresStore has its own pool, so two stores stand in for two processes that both pass
 * the per-process buffered-reflection guard and write a reflection of the same record at once.
 */
describe('PostgreSQL buffered reflections under concurrency', () => {
  const schemaName = `om_32378_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  const WRITES_PER_STORE = 4;
  const lines = Array.from({ length: 20 }, (_, i) => `- line ${i + 1}`);
  let stores: PostgresStore[];
  let memories: MemoryStorage[];
  let pool: Pool;

  beforeAll(async () => {
    pool = new Pool({ connectionString });
    stores = [0, 1].map(i => new PostgresStore({ ...TEST_CONFIG, id: `om-32378-${i}`, schemaName }));
    await stores[0]!.init();
    await stores[1]!.init();
    memories = await Promise.all(stores.map(async store => (await store.getStore('memory'))!));
  });

  afterAll(async () => {
    await Promise.all(stores.map(store => store.close().catch(() => {})));
    await pool.query(`DROP SCHEMA IF EXISTS "${schemaName}" CASCADE`);
    await pool.end();
  });

  const recordWithObservations = async () => {
    const resourceId = `resource-${randomUUID()}`;
    const record = await memories[0]!.initializeObservationalMemory({
      threadId: null,
      resourceId,
      scope: 'resource',
      config: { observationThreshold: 5000, reflectionThreshold: 40000 },
    });
    await memories[0]!.updateActiveObservations({
      id: record.id,
      observations: lines.join('\n'),
      tokenCount: 2000,
      lastObservedAt: new Date(Date.now() - 1000),
    });
    // Both processes read an empty buffer before either reflection lands.
    for (const memory of memories) {
      expect((await memory.getObservationalMemory(null, resourceId))!.bufferedReflection ?? '').toBe('');
    }
    return { id: record.id, resourceId };
  };

  it('keeps one summary when both stores reflect the same lines at once, and activates it once', async () => {
    const { id, resourceId } = await recordWithObservations();
    const writes = memories.flatMap((memory, store) =>
      Array.from({ length: WRITES_PER_STORE }, (_, i) => ({
        memory,
        reflection: `- summary ${store}.${i}`,
        tokens: 10 + store * WRITES_PER_STORE + i,
      })),
    );

    await Promise.all(
      writes.map(({ memory, reflection, tokens }) =>
        memory.updateBufferedReflection({
          id,
          reflection,
          tokenCount: tokens,
          inputTokenCount: 1000,
          reflectedObservationLineCount: 10,
        }),
      ),
    );

    const stored = (await memories[1]!.getObservationalMemory(null, resourceId))!;
    const winner = writes.find(write => write.reflection === stored.bufferedReflection);
    expect(winner).toBeDefined();
    expect(stored).toMatchObject({
      bufferedReflectionTokens: winner!.tokens,
      bufferedReflectionInputTokens: 1000,
      reflectedObservationLineCount: 10,
    });

    const swapped = await memories[0]!.swapBufferedReflectionToActive({
      currentRecord: stored,
      tokenCount: 0,
      newRecordId: randomUUID(),
    });
    expect(swapped.activeObservations).toBe(`${winner!.reflection}\n\n${lines.slice(10).join('\n')}`);
  });

  it('keeps the summary of the longest prefix when both stores write at once', async () => {
    const { id, resourceId } = await recordWithObservations();
    await Promise.all(
      [5, 15, 10, 12].flatMap(count =>
        memories.map((memory, store) =>
          memory.updateBufferedReflection({
            id,
            reflection: `- store ${store} summary of lines 1-${count}`,
            tokenCount: count,
            inputTokenCount: count * 100,
            reflectedObservationLineCount: count,
          }),
        ),
      ),
    );

    const stored = (await memories[0]!.getObservationalMemory(null, resourceId))!;
    expect(stored.bufferedReflection).toMatch(/^- store [01] summary of lines 1-15$/);
    expect(stored).toMatchObject({
      bufferedReflectionTokens: 15,
      bufferedReflectionInputTokens: 1500,
      reflectedObservationLineCount: 15,
    });
  });
});
