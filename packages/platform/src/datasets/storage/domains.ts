import {
  DatasetItemIdentityConflictError,
  DatasetsStorage,
  ExperimentsStorage,
  validateDatasetItemPayloadSerialization,
} from '@mastra/core/storage';
import type { BatchInsertItemsInput, DatasetItem, DatasetRecord } from '@mastra/core/storage';
import { PlatformDatasetsStorageBatchError, PlatformDatasetsStorageError } from './errors';
import { datasetsOperations, experimentsOperations } from './operations';
import type { Operation, StorageDomainName } from './operations';
import type { Transport } from './transport';

/** @internal Chunk caps for `batchInsertItems`; whichever is reached first ends a chunk. */
export interface ChunkLimits {
  maxItems: number;
  maxBytes: number;
}

export const DEFAULT_CHUNK_LIMITS: ChunkLimits = { maxItems: 500, maxBytes: 4 * 1024 * 1024 };

type Handler = (args: unknown[]) => Promise<unknown>;

/**
 * Forwards every public storage method to the Platform as one operation. Other members (logger
 * plumbing, `init`, `dangerouslyClearAll`) stay on the instance.
 */
function forward<T extends object>(
  target: T,
  domain: StorageDomainName,
  operations: readonly Operation[],
  transport: Transport,
  overrides: Partial<Record<Operation, Handler>> = {},
): T {
  const forwarded = new Map<PropertyKey, Handler>(
    operations.map(op => [op, overrides[op] ?? ((args: unknown[]) => transport.request(domain, op, args))]),
  );
  return new Proxy(target, {
    get(obj, prop, receiver) {
      const handler = forwarded.get(prop);
      // Async, so a payload check rejects like a local store's method instead of throwing synchronously.
      if (handler) return async (...args: unknown[]) => handler(args);
      const value = Reflect.get(obj, prop, receiver);
      return typeof value === 'function' ? value.bind(obj) : value;
    },
  });
}

const notForwarded = (): never => {
  throw new Error('Mastra Platform datasets storage forwards calls at the public method level');
};

const platformOwnsData = (domain: StorageDomainName) =>
  new Error(`Mastra Platform ${domain} storage: dangerouslyClearAll isn't available; the Platform owns this data`);

// Rejects payloads that JSON would change (undefined, NaN, Dates, cycles) before they're sent, with
// the error a local store throws.
function checkPayload(op: 'addItem' | 'updateItem', args: unknown[]) {
  const input = args[0] as Record<string, unknown>;
  if (op === 'addItem') {
    const { datasetId: _d, filters: _f, ...item } = input;
    validateDatasetItemPayloadSerialization(item, 'items[0]');
  } else {
    const { id: _i, datasetId: _d, filters: _f, ...payload } = input;
    validateDatasetItemPayloadSerialization(payload, 'item');
  }
}

export class PlatformDatasetsDomain extends DatasetsStorage {
  constructor(transport: Transport, limits: ChunkLimits) {
    super();
    const send = (op: Operation) => (args: unknown[]) => transport.request('datasets', op, args);
    return forward(this, 'datasets', datasetsOperations, transport, {
      addItem: args => (checkPayload('addItem', args), send('addItem')(args)),
      updateItem: args => (checkPayload('updateItem', args), send('updateItem')(args)),
      batchInsertItems: args => batchInsertItems(transport, limits, args[0] as BatchInsertItemsInput),
    });
  }

  override async init(): Promise<void> {}
  override async dangerouslyClearAll(): Promise<void> {
    throw platformOwnsData('datasets');
  }

  createDataset = notForwarded;
  getDatasetById = notForwarded;
  deleteDataset = notForwarded;
  listDatasets = notForwarded;
  listItems = notForwarded;
  getItemById = notForwarded;
  getItemsByVersion = notForwarded;
  getItemHistory = notForwarded;
  createDatasetVersion = notForwarded;
  listDatasetVersions = notForwarded;
  protected _doUpdateDataset = notForwarded;
  protected _doAddItem = notForwarded;
  protected _doUpdateItem = notForwarded;
  protected _doDeleteItem = notForwarded;
  protected _doPurgeItem = notForwarded;
  protected _doBatchInsertItems = notForwarded;
  protected _doBatchDeleteItems = notForwarded;
}

export class PlatformExperimentsDomain extends ExperimentsStorage {
  constructor(transport: Transport) {
    super();
    return forward(this, 'experiments', experimentsOperations, transport);
  }

  override async init(): Promise<void> {}
  override async dangerouslyClearAll(): Promise<void> {
    throw platformOwnsData('experiments');
  }

  createExperiment = notForwarded;
  updateExperiment = notForwarded;
  getExperimentById = notForwarded;
  listExperiments = notForwarded;
  deleteExperiment = notForwarded;
  addExperimentResult = notForwarded;
  upsertExperimentResult = notForwarded;
  updateExperimentResult = notForwarded;
  getExperimentResultById = notForwarded;
  listExperimentResults = notForwarded;
  deleteExperimentResults = notForwarded;
  getReviewSummary = notForwarded;
}

/** Greedy, in input order: a chunk ends before the item that would pass either cap. */
export function planChunks(items: readonly unknown[], limits: ChunkLimits): Array<{ start: number; end: number }> {
  const chunks: Array<{ start: number; end: number }> = [];
  let start = 0;
  let bytes = 0;
  for (const [index, item] of items.entries()) {
    // The bytes this item adds to the request body, with its separating comma.
    const size = Buffer.byteLength(JSON.stringify(item) ?? 'null') + 1;
    if (index > start && (index - start >= limits.maxItems || bytes + size > limits.maxBytes)) {
      chunks.push({ start, end: index });
      start = index;
      bytes = 0;
    }
    bytes += size;
  }
  if (items.length > start || items.length === 0) chunks.push({ start, end: items.length });
  return chunks;
}

/**
 * Sends large inserts in chunks, one after another. Each chunk is one transaction on the Platform and
 * creates one dataset version, so an import of N chunks creates N versions.
 */
async function batchInsertItems(transport: Transport, limits: ChunkLimits, input: BatchInsertItemsInput) {
  for (const [index, item] of input.items.entries()) {
    validateDatasetItemPayloadSerialization(item, `items[${index}]`);
  }
  const chunks = planChunks(input.items, limits);
  if (chunks.length === 1) return transport.request('datasets', 'batchInsertItems', [input]);

  const dataset = (await transport.request('datasets', 'getDatasetById', [
    { id: input.datasetId, ...(input.filters && { filters: input.filters }) },
  ])) as DatasetRecord | null;
  const previousVersion = dataset?.version;
  let lastVersion = previousVersion ?? 0;
  const savedItems: DatasetItem[] = [];
  const savedVersions: number[] = [];

  for (const [k, chunk] of chunks.entries()) {
    let result: DatasetItem[];
    try {
      result = (await transport.request('datasets', 'batchInsertItems', [
        { ...input, items: input.items.slice(chunk.start, chunk.end) },
      ])) as DatasetItem[];
    } catch (error) {
      const cause = withGlobalIndexes(error, chunk.start);
      const unknown = isOutcomeUnknown(cause);
      if (k === 0 && !unknown) throw cause;
      throw new PlatformDatasetsStorageBatchError({
        total: input.items.length,
        savedItems,
        savedVersions,
        previousVersion,
        failedChunk: chunk,
        failedChunkOutcome: unknown ? 'unknown' : 'not_saved',
        cause: cause instanceof Error ? cause : new Error(String(cause)),
      });
    }
    // Items resolved to an existing externalId keep their old version; new ones share the chunk's version.
    const version = Math.max(...result.map(item => item.datasetVersion));
    if (version > lastVersion) {
      savedVersions.push(version);
      lastVersion = version;
    }
    savedItems.push(...result);
  }
  return savedItems;
}

// Conflict indexes refer to the chunk; callers sent the whole list.
function withGlobalIndexes(error: unknown, offset: number): unknown {
  if (offset === 0 || !(error instanceof DatasetItemIdentityConflictError)) return error;
  return new DatasetItemIdentityConflictError(error.conflicts.map(c => ({ ...c, index: c.index + offset })));
}

// The chunk may have committed when no answer came back, or the Platform said a write may have been applied.
function isOutcomeUnknown(error: unknown): boolean {
  if (!(error instanceof PlatformDatasetsStorageError)) return false;
  return (
    error.id === 'DATASETS_STORAGE_TIMEOUT' ||
    (error.id === 'DATASETS_STORAGE_NETWORK' && !error.retrySafe) ||
    (error.id === 'STORAGE_UNAVAILABLE' && !error.retrySafe) ||
    (error.id === 'DATASETS_STORAGE_HTTP_ERROR' && error.status !== undefined && error.status >= 500)
  );
}
