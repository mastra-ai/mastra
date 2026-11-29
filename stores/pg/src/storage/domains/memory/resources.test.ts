import { randomUUID } from 'node:crypto';
import { TABLE_RESOURCES } from '@mastra/core/storage';
import type { MemoryStorage } from '@mastra/core/storage';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PostgresStore } from '../../index';
import { TEST_CONFIG } from '../../test-utils';

/**
 * Regression tests for https://github.com/mastra-ai/mastra/issues/30543.
 *
 * Resource metadata must physically land as a JSONB object, not a JSON string
 * scalar. `getResourceById` parses string values back into objects while
 * reading, which masks the defect on API round trips, so these tests assert
 * against the raw row with `jsonb_typeof`, `->>` and `@>`.
 */
describe('PostgreSQL resource metadata JSONB storage', () => {
  const schemaName = `res_meta_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  const table = `"${schemaName}"."${TABLE_RESOURCES}"`;
  let store: PostgresStore;
  let memory: MemoryStorage;

  const selectRow = (resourceId: string) =>
    store.db.one<{ metadata: unknown; jsonType: string; kind: string | null; contains: boolean }>(
      `SELECT metadata, jsonb_typeof(metadata) AS "jsonType", metadata ->> 'kind' AS kind, metadata @> '{"kind":"unit"}'::jsonb AS contains
         FROM ${table} WHERE id = $1`,
      [resourceId],
    );

  beforeAll(async () => {
    store = new PostgresStore({ ...TEST_CONFIG, id: `res-meta-${randomUUID()}`, schemaName });
    await store.init();
    memory = (await store.getStore('memory'))!;
  });

  afterAll(async () => {
    await store?.db.none(`DROP SCHEMA IF EXISTS "${schemaName}" CASCADE`).catch(() => {});
    await store?.close().catch(() => {});
  });

  it('saveResource stores metadata as a JSONB object that PostgreSQL can query', async () => {
    const resourceId = `resource-${randomUUID()}`;
    const metadata = { kind: 'unit', nested: { count: 2 } };

    const saved = await memory.saveResource({
      resource: { id: resourceId, workingMemory: '{}', metadata, createdAt: new Date(), updatedAt: new Date() },
    });
    expect(saved.metadata).toEqual(metadata);

    const row = await selectRow(resourceId);
    expect(row.jsonType).toBe('object');
    expect(row.kind).toBe('unit');
    expect(row.contains).toBe(true);
    expect(row.metadata).toEqual(metadata);

    expect((await memory.getResourceById({ resourceId }))!.metadata).toEqual(metadata);
  });

  it('updateResource on a missing row stores metadata as a JSONB object', async () => {
    const resourceId = `resource-${randomUUID()}`;
    const metadata = { kind: 'unit' };

    const updated = await memory.updateResource({ resourceId, metadata });
    expect(updated.metadata).toEqual(metadata);

    const row = await selectRow(resourceId);
    expect(row.jsonType).toBe('object');
    expect(row.kind).toBe('unit');
    expect(row.contains).toBe(true);

    expect((await memory.getResourceById({ resourceId }))!.metadata).toEqual(metadata);
  });

  it('updateResource on an existing row merges metadata and keeps it a JSONB object', async () => {
    const resourceId = `resource-${randomUUID()}`;
    await memory.saveResource({
      resource: {
        id: resourceId,
        metadata: { kind: 'unit', keep: true },
        createdAt: new Date(),
        updatedAt: new Date(),
      },
    });

    await memory.updateResource({ resourceId, metadata: { extra: 'x' } });

    const expected = { kind: 'unit', keep: true, extra: 'x' };
    expect((await memory.getResourceById({ resourceId }))!.metadata).toEqual(expected);

    const row = await selectRow(resourceId);
    expect(row.jsonType).toBe('object');
    expect(row.contains).toBe(true);
    expect(row.metadata).toEqual(expected);
  });

  it('repairs Unicode on save and stores the repaired JSONB object', async () => {
    const resourceId = `resource-${randomUUID()}`;
    const metadata = {
      kind: 'unit',
      nul: 'a\0b',
      loneSurrogate: 'x\uD800y',
      literal: String.raw`literal\u0000`,
    };
    const expected = {
      kind: 'unit',
      nul: 'ab',
      loneSurrogate: 'x\uFFFDy',
      literal: String.raw`literal\u0000`,
    };

    const saved = await memory.saveResource({
      resource: { id: resourceId, metadata, createdAt: new Date(), updatedAt: new Date() },
    });
    expect(saved.metadata).toEqual(expected);

    const row = await selectRow(resourceId);
    expect(row.jsonType).toBe('object');
    expect(row.metadata).toEqual(expected);

    expect((await memory.getResourceById({ resourceId }))!.metadata).toEqual(expected);
  });

  it('uses one metadata snapshot for getter-backed metadata so the write result matches a fresh read', async () => {
    const resourceId = `resource-${randomUUID()}`;
    let reads = 0;
    const resource = {
      id: resourceId,
      workingMemory: '{}',
      createdAt: new Date(),
      updatedAt: new Date(),
    };
    Object.defineProperty(resource, 'metadata', {
      enumerable: true,
      configurable: true,
      get() {
        reads += 1;
        return { kind: 'unit', revision: reads };
      },
    });

    const saved = await memory.saveResource({ resource });
    const read = await memory.getResourceById({ resourceId });

    // The getter must be read once, and the value written must be the value returned.
    expect(reads).toBe(1);
    expect(saved.metadata).toEqual({ kind: 'unit', revision: 1 });
    expect(read!.metadata).toEqual(saved.metadata);

    const row = await selectRow(resourceId);
    expect(row.jsonType).toBe('object');
    expect(row.metadata).toEqual(saved.metadata);
  });
});
