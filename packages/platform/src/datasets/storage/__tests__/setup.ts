import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { InMemoryStore } from '@mastra/core/storage';
import type { DatasetsStorage, ExperimentsStorage, MastraCompositeStore } from '@mastra/core/storage';
import { LibSQLStore } from '@mastra/libsql';
import { DatasetsPlatform, ExperimentsPlatform } from '../domains';
import type { StorageDomainOptions } from '../domains';
import { startStandin } from './standin';
import type { Standin, StandinOptions } from './standin';

export const BACKINGS = ['in-memory', 'libsql'] as const;
export type BackingName = (typeof BACKINGS)[number];

/** A real store behind a stand-in, and a client factory pointed at it. */
export interface Backed {
  name: BackingName;
  standin: Standin;
  datasets: DatasetsStorage;
  experiments: ExperimentsStorage;
  /** Records each retry wait instead of sleeping. */
  sleeps: number[];
  client(options?: Partial<StorageDomainOptions>): { datasets: DatasetsPlatform; experiments: ExperimentsPlatform };
  /** Clears the backing directly: the Platform never accepts `dangerouslyClearAll` over the wire. */
  clear(): Promise<void>;
  close(): Promise<void>;
}

export async function startBacked(name: BackingName, options: Omit<StandinOptions, 'storage'> = {}): Promise<Backed> {
  let directory: string | undefined;
  let storage: MastraCompositeStore;
  if (name === 'libsql') {
    directory = mkdtempSync(join(tmpdir(), 'platform-datasets-storage-'));
    storage = new LibSQLStore({ id: 'standin-libsql', url: `file:${join(directory, 'standin.db')}` });
  } else {
    storage = new InMemoryStore();
  }
  await storage.init();
  const standin = await startStandin({ ...options, storage });
  const datasets = (await storage.getStore('datasets'))!;
  const experiments = (await storage.getStore('experiments'))!;
  const sleeps: number[] = [];
  let clock = 0;
  return {
    name,
    standin,
    datasets,
    experiments,
    sleeps,
    client: (overrides = {}) => {
      const options: StorageDomainOptions = {
        apiUrl: standin.url,
        projectId: 'proj_1',
        accessToken: 'token',
        ...overrides,
        retry: {
          // Waits are recorded and advance a virtual clock, so the retry budget plays out without sleeping.
          sleep: async (ms: number) => {
            sleeps.push(ms);
            clock += ms;
          },
          now: () => clock,
          random: () => 1,
          ...overrides.retry,
        },
      };
      return { datasets: new DatasetsPlatform(options), experiments: new ExperimentsPlatform(options) };
    },
    clear: async () => {
      // Requests the client gave up on may still be running; let them finish before clearing.
      await standin.idle();
      await datasets.dangerouslyClearAll();
      await experiments.dangerouslyClearAll();
      standin.reset();
      sleeps.length = 0;
      clock = 0;
    },
    close: async () => {
      await standin.close();
      if (directory) rmSync(directory, { recursive: true, force: true });
    },
  };
}
