import { randomUUID } from 'node:crypto';
import { TABLE_RESOURCES } from '@mastra/core/storage';
import type { MemoryStorage, StorageResourceType } from '@mastra/core/storage';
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

  it('keeps metadata exposed through a class getter when saving and reading it back', async () => {
    const resourceId = `resource-${randomUUID()}`;
    let reads = 0;

    // A class accessor lives on the prototype and is not enumerable, so a spread copy of the
    // resource does not carry it. The metadata must still be read from the resource itself.
    class GetterBackedResource implements StorageResourceType {
      id: string;
      workingMemory = '{}';
      createdAt: Date;
      updatedAt: Date;

      constructor(id: string, createdAt: Date, updatedAt: Date) {
        this.id = id;
        this.createdAt = createdAt;
        this.updatedAt = updatedAt;
      }

      get metadata(): Record<string, unknown> {
        reads += 1;
        return { kind: 'unit', source: 'class-getter' };
      }
    }

    const resource = new GetterBackedResource(resourceId, new Date(), new Date());
    const saved = await memory.saveResource({ resource });
    const read = await memory.getResourceById({ resourceId });

    // The getter is read once and its value reaches both the row and the returned record.
    expect(reads).toBe(1);
    expect(saved.metadata).toEqual({ kind: 'unit', source: 'class-getter' });
    expect(read!.metadata).toEqual(saved.metadata);

    const row = await selectRow(resourceId);
    expect(row.jsonType).toBe('object');
    expect(row.kind).toBe('unit');
    expect(row.contains).toBe(true);
    expect(row.metadata).toEqual(saved.metadata);
  });

  it('reads a non-enumerable accessor and writes NULL for absent metadata', async () => {
    const accessorId = `resource-${randomUUID()}`;
    let reads = 0;
    const accessorResource = {
      id: accessorId,
      workingMemory: '{}',
      createdAt: new Date(),
      updatedAt: new Date(),
    };
    Object.defineProperty(accessorResource, 'metadata', {
      enumerable: false,
      configurable: true,
      get() {
        reads += 1;
        return { kind: 'unit', source: 'non-enumerable-accessor' };
      },
    });

    const saved = await memory.saveResource({ resource: accessorResource });

    expect(reads).toBe(1);
    expect(saved.metadata).toEqual({ kind: 'unit', source: 'non-enumerable-accessor' });
    expect((await memory.getResourceById({ resourceId: accessorId }))!.metadata).toEqual(saved.metadata);

    const accessorRow = await selectRow(accessorId);
    expect(accessorRow.jsonType).toBe('object');
    expect(accessorRow.metadata).toEqual(saved.metadata);

    // A resource that carries no metadata at all keeps storing NULL instead of failing.
    const bareId = `resource-${randomUUID()}`;
    const bare = await memory.saveResource({
      resource: { id: bareId, workingMemory: '{}', createdAt: new Date(), updatedAt: new Date() },
    });
    expect(bare.metadata).toBeUndefined();

    const bareRow = await store.db.one<{ jsonType: string | null }>(
      `SELECT jsonb_typeof(metadata) AS "jsonType" FROM ${table} WHERE id = $1`,
      [bareId],
    );
    expect(bareRow.jsonType).toBeNull();
  });
});
