import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { LibSQLVector } from '@mastra/libsql';
import { PgVector } from '@mastra/pg';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { closeVectorStore, createVectorStore } from '../storage-factory.js';

const directories: string[] = [];

afterEach(() => {
  vi.restoreAllMocks();
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

describe('closeVectorStore', () => {
  it('closes a libsql vector store it created, once', async () => {
    const directory = mkdtempSync(path.join(tmpdir(), 'mastracode-vector-'));
    directories.push(directory);
    const close = vi.spyOn(LibSQLVector.prototype, 'close');
    const vector = await createVectorStore({
      backend: 'libsql',
      isRemote: false,
      url: `file:${path.join(directory, 'mastra.db')}`,
      vectorUrl: `file:${path.join(directory, 'vectors.db')}`,
    });

    await closeVectorStore(vector!);
    await closeVectorStore(vector!);

    expect(close).toHaveBeenCalledOnce();
  });

  it('disconnects the connection pool of a Postgres vector store it created', async () => {
    // Calls through, so the pool the constructor opened is really ended. Port 1 refuses at once.
    const disconnect = vi.spyOn(PgVector.prototype, 'disconnect');
    const vector = await createVectorStore({
      backend: 'pg',
      connectionString: 'postgresql://127.0.0.1:1/unused',
    });

    expect(vector).toBeInstanceOf(PgVector);
    await closeVectorStore(vector!);

    expect(disconnect).toHaveBeenCalledOnce();
    expect((vector as PgVector).pool.ended).toBe(true);
  });

  it('leaves a vector store it did not create open', async () => {
    const directory = mkdtempSync(path.join(tmpdir(), 'mastracode-vector-'));
    directories.push(directory);
    const vector = new LibSQLVector({ id: 'caller-vector', url: `file:${path.join(directory, 'caller.db')}` });
    const close = vi.spyOn(vector, 'close');

    await closeVectorStore(vector);

    expect(close).not.toHaveBeenCalled();
    await expect(vector.listIndexes()).resolves.toEqual(expect.any(Array));
    await vector.close();
  });
});
