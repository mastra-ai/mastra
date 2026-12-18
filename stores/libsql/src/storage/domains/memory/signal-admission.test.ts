import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { createChildProcessMemoryStorage, createSignalAdmissionTest } from '@internal/storage-test-utils';
import { createClient } from '@libsql/client';
import type { Client } from '@libsql/client';
import type { MastraStorage } from '@mastra/core/storage';
import { afterAll, describe, vi } from 'vitest';

import { LibSQLStore } from '../../index';

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const dirs: string[] = [];
const clients: Client[] = [];
afterAll(() => {
  for (const client of clients.splice(0)) client.close();
  for (const dir of dirs.splice(0)) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // On Windows the local driver keeps a closed database file open until the process exits; the
      // directory is under the OS temp dir.
    }
  }
});

function tempDbUrl(): string {
  const dir = mkdtempSync(join(tmpdir(), 'libsql-signal-admission-'));
  dirs.push(dir);
  return `file:${join(dir, 'mastra.db')}`;
}

/** Reads the rows and fences of the database at `url` directly, through a client of its own. */
function inspectDatabase(url: string) {
  const client = createClient({ url, timeout: 5_000 });
  clients.push(client);
  return {
    async signalRows(threadId: string) {
      const result = await client.execute({
        sql: `SELECT id, thread_id FROM mastra_messages WHERE thread_id LIKE 'mastra-queue:%:' || ? ORDER BY id`,
        args: [threadId],
      });
      return Object.fromEntries(
        result.rows.map(row => [row.id as string, (row.thread_id as string).replace(threadId, 'T')]),
      );
    },
    async fenceGeneration(runId: string) {
      const result = await client.execute({
        sql: `SELECT generation FROM mastra_memory_run_fences WHERE runId = ?`,
        args: [runId],
      });
      const row = result.rows[0];
      return row ? Number(row.generation) : undefined;
    },
  };
}

// Two stores on one file in this process: each has its own connections and write queue, so every
// answer that depends on the other's writes must come from the database.
describe('LibSQL signal run admission, two stores on one file', () => {
  const url = tempDbUrl();
  const storage = new LibSQLStore({ id: 'signal-admission', url });
  const peerStorage = new LibSQLStore({ id: 'signal-admission-peer', url });
  afterAll(async () => {
    await peerStorage.close();
    await storage.close();
  });
  createSignalAdmissionTest({ storage, peerStorage, inspect: inspectDatabase(url) });
});

// The peer's calls are served by a child process on the same file, so its transactions run at the same
// time as this process's and the races depend on SQLite's write lock.
describe('LibSQL signal run admission, with a second process on the same file', () => {
  const url = tempDbUrl();
  const storage = new LibSQLStore({ id: 'signal-admission-cross-process', url });
  let child: Awaited<ReturnType<typeof createChildProcessMemoryStorage>> | undefined;
  const peerStorage = {
    init: async () => {
      // The parent creates the tables first, so the child's init does not race it.
      await storage.init();
      child ??= await createChildProcessMemoryStorage({
        modulePath: fileURLToPath(new URL('./index.ts', import.meta.url)),
        exportName: 'MemoryLibSQL',
        options: { url },
      });
    },
    getStore: async () => child!.storage,
  } as unknown as MastraStorage;
  afterAll(async () => {
    await child?.close();
    await storage.close();
  });
  createSignalAdmissionTest({ storage, peerStorage, inspect: inspectDatabase(url) });
});
