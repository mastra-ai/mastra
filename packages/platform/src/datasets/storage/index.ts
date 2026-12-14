import type { DatasetsStorage, ExperimentsStorage } from '@mastra/core/storage';
import { DEFAULT_CHUNK_LIMITS, PlatformDatasetsDomain, PlatformExperimentsDomain } from './domains';
import type { ChunkLimits } from './domains';
import { Transport } from './transport';
import type { TransportOptions } from './transport';

export { PlatformDatasetsStorageBatchError, PlatformDatasetsStorageError } from './errors';

/**
 * A Mastra Platform project's datasets and experiments as core storage domains, for your own
 * `MastraCompositeStore`. The keys match the composite store's domain keys.
 */
export interface PlatformDatasetsStorage {
  datasets: DatasetsStorage;
  experiments: ExperimentsStorage;
}

export interface PlatformDatasetsStorageOptions extends TransportOptions {
  /** @internal */
  chunk?: Partial<ChunkLimits>;
}

/** @internal */
export function createPlatformDatasetsStorage(options: PlatformDatasetsStorageOptions): PlatformDatasetsStorage {
  const transport = new Transport(options);
  return {
    datasets: new PlatformDatasetsDomain(transport, { ...DEFAULT_CHUNK_LIMITS, ...options.chunk }),
    experiments: new PlatformExperimentsDomain(transport),
  };
}
