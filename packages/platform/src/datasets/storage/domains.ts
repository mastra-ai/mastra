import {
  DatasetItemIdentityConflictError,
  DatasetsStorage,
  ExperimentsStorage,
  validateDatasetItemPayloadSerialization,
} from '@mastra/core/storage';
import type { BatchInsertItemsInput, DatasetItem } from '@mastra/core/storage';
import { PlatformDatasetsStorageBatchError } from './errors';
import { datasetsOperations, experimentsOperations, operationKind } from './operations';
import type { Operation, StorageDomainName } from './operations';
import { sentArgs, Transport } from './transport';
import type { TransportOptions } from './transport';
import { encodeArgs } from './wire';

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
    // `expectedItemVersion` is control metadata, not item data: keep it out of the payload check.
    const { id: _i, datasetId: _d, filters: _f, expectedItemVersion: _v, ...payload } = input;
    validateDatasetItemPayloadSerialization(payload, 'item');
  }
}

/** Built by `MastraProject` from its resolved credentials; `retry` and `chunk` are test-only knobs. */
export interface StorageDomainOptions extends TransportOptions {
  chunk?: Partial<ChunkLimits>;
}

/**
 * A Mastra Platform project's datasets as a storage domain, from `project.getDatasetsStorage()`. Every
 * public method is one request to the project's datasets-storage route. A large `batchInsertItems` is
 * sent in chunks of up to 500 items or 4 MiB, each creating one dataset version.
 */
export class DatasetsPlatform extends DatasetsStorage {
  constructor(options: StorageDomainOptions) {
    super();
    const transport = new Transport(options);
    const limits: ChunkLimits = { ...DEFAULT_CHUNK_LIMITS, ...options.chunk };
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

/** A Mastra Platform project's experiments as a storage domain, from `project.getExperimentsStorage()`. */
export class ExperimentsPlatform extends ExperimentsStorage {
  constructor(options: StorageDomainOptions) {
    super();
    const transport = new Transport(options);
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
 * creates one dataset version, so an import of N chunks creates N versions. A chunk counts as saved only
 * when the Platform answers it with one item per item sent.
 */
async function batchInsertItems(transport: Transport, limits: ChunkLimits, input: BatchInsertItemsInput) {
  for (const [index, item] of input.items.entries()) {
    validateDatasetItemPayloadSerialization(item, `items[${index}]`);
  }
  const chunks = planChunks(input.items, limits);
  const saved: DatasetItem[] = [];
  for (const chunk of chunks) {
    try {
      const items = input.items.slice(chunk.start, chunk.end);
      saved.push(
        ...((await transport.request('datasets', 'batchInsertItems', [{ ...input, items }])) as DatasetItem[]),
      );
    } catch (error) {
      const cause = withGlobalIndexes(error, chunk.start);
      // Nothing was saved: the chunk's own error says all there is to say.
      if (chunk.start === 0) throw cause;
      throw new PlatformDatasetsStorageBatchError({
        savedItems: chunk.start,
        totalItems: input.items.length,
        retrySafe: operationKind('batchInsertItems', sentArgs(encodeArgs([input]))) !== 'write',
        cause: cause instanceof Error ? cause : new Error(String(cause)),
      });
    }
  }
  return saved;
}

// Conflict indexes refer to the chunk; callers sent the whole list.
function withGlobalIndexes(error: unknown, offset: number): unknown {
  if (offset === 0 || !(error instanceof DatasetItemIdentityConflictError)) return error;
  return new DatasetItemIdentityConflictError(error.conflicts.map(c => ({ ...c, index: c.index + offset })));
}
