import {
  compareByField,
  DatasetItemIdentityConflictError,
  DatasetsStorage,
  ExperimentsStorage,
  resolveListOrderBy,
  validateDatasetItemPayloadSerialization,
} from '@mastra/core/storage';
import type {
  BatchDeleteItemsInput,
  BatchInsertItemsInput,
  DatasetItem,
  DatasetItemOrderByField,
  DatasetOrderByField,
  DatasetRecord,
  ExperimentOrderByField,
  ExperimentResultOrderByField,
  ListDatasetItemsInput,
} from '@mastra/core/storage';
import { PlatformDatasetsStorageBatchError } from './errors';
import { datasetsOperations, experimentsOperations, operationKind } from './operations';
import type { Operation, StorageDomainName } from './operations';
import { sentArgs, Transport } from './transport';
import type { TransportOptions } from './transport';
import { encodeArgs } from './wire';

/** @internal Chunk caps for `batchInsertItems` and `batchDeleteItems`; whichever is reached first ends a chunk. */
export interface ChunkLimits {
  maxItems: number;
  maxBytes: number;
}

export const DEFAULT_CHUNK_LIMITS: ChunkLimits = { maxItems: 500, maxBytes: 4 * 1024 * 1024 };

/** @internal Rows per request when a call reads every row (`perPage: false`, `getItemsByVersion`). */
export const DEFAULT_PAGE_SIZE = 500;

type Handler = (args: unknown[]) => Promise<unknown>;

const sender = (transport: Transport, domain: StorageDomainName) => (op: Operation) => (args: unknown[]) =>
  transport.request(domain, op, args);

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

/** Built by `MastraProject` from its resolved credentials; `retry`, `chunk` and `pageSize` are test-only knobs. */
export interface StorageDomainOptions extends TransportOptions {
  chunk?: Partial<ChunkLimits>;
  pageSize?: number;
}

/**
 * A Mastra Platform project's datasets as a storage domain, from `project.getDatasetsStorage()`. Every
 * public method is one request to the project's datasets-storage route, except:
 * - A list with `perPage: false`, and `getItemsByVersion`, read pages of 500 rows until every row is read.
 * - A large `batchInsertItems` or `batchDeleteItems` is sent in chunks of up to 500 items or 4 MiB, each
 *   creating one dataset version.
 */
export class DatasetsPlatform extends DatasetsStorage {
  constructor(options: StorageDomainOptions) {
    super();
    const transport = new Transport(options);
    const limits: ChunkLimits = { ...DEFAULT_CHUNK_LIMITS, ...options.chunk };
    const pageSize = options.pageSize ?? DEFAULT_PAGE_SIZE;
    const send = sender(transport, 'datasets');
    return forward(this, 'datasets', datasetsOperations, transport, {
      addItem: args => (checkPayload('addItem', args), send('addItem')(args)),
      updateItem: args => (checkPayload('updateItem', args), send('updateItem')(args)),
      batchInsertItems: args => batchInsertItems(transport, limits, args[0] as BatchInsertItemsInput),
      batchDeleteItems: args => batchDeleteItems(transport, limits, args[0] as BatchDeleteItemsInput),
      listDatasets: paged(send('listDatasets'), 'datasets', pageSize, DATASET_ORDER),
      listDatasetVersions: paged(send('listDatasetVersions'), 'versions', pageSize),
      // The current version holds the same rows and pins them, so writes during the read can't move them.
      listItems: paged(send('listItems'), 'items', pageSize, ITEM_ORDER, async input => {
        const { datasetId, filters, version } = input as ListDatasetItemsInput;
        const current = () => send('getDatasetById')([{ id: datasetId, filters }]);
        return { ...input, version: version ?? ((await current()) as DatasetRecord | null)?.version };
      }),
      getItemsByVersion: args => {
        const input = { ...(args[0] as { datasetId: string; version: number }), pagination: { page: 0 } };
        return readAll(send('listItems'), 'items', input, pageSize, ITEM_ORDER);
      },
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
    const pageSize = options.pageSize ?? DEFAULT_PAGE_SIZE;
    const send = sender(transport, 'experiments');
    return forward(this, 'experiments', experimentsOperations, transport, {
      listExperiments: paged(send('listExperiments'), 'experiments', pageSize, EXPERIMENT_ORDER),
      listExperimentResults: paged(send('listExperimentResults'), 'results', pageSize, RESULT_ORDER),
    });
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

interface ListOrder {
  fields: readonly string[];
  default: { field: string; direction: 'ASC' | 'DESC' };
}

// The `orderBy` fields each list accepts, and its default, as core's stores resolve them.
const DATASET_ORDER: ListOrder = {
  fields: ['createdAt', 'updatedAt', 'name'] satisfies DatasetOrderByField[],
  default: { field: 'createdAt', direction: 'DESC' },
};
const ITEM_ORDER: ListOrder = {
  fields: ['createdAt', 'updatedAt'] satisfies DatasetItemOrderByField[],
  default: { field: 'createdAt', direction: 'DESC' },
};
const EXPERIMENT_ORDER: ListOrder = {
  fields: ['createdAt', 'status'] satisfies ExperimentOrderByField[],
  default: { field: 'createdAt', direction: 'DESC' },
};
const RESULT_ORDER: ListOrder = {
  fields: ['startedAt', 'createdAt'] satisfies ExperimentResultOrderByField[],
  default: { field: 'startedAt', direction: 'ASC' },
};

interface ListInput {
  pagination: { page: number; perPage?: number | false };
  orderBy?: { field?: string; direction?: 'ASC' | 'DESC' };
}

/** A list method: one request, or `readAll` when the caller asks for every row. */
const paged =
  (send: Handler, key: string, pageSize: number, order?: ListOrder, pin?: Pin): Handler =>
  async args => {
    const input = args[0] as ListInput;
    if (input.pagination.perPage !== false) return send(args);
    return everyRow(key, input, await readAll(send, key, input, pageSize, order, pin));
  };

/** Narrows a read of several pages to rows that writes can't move. */
type Pin = (input: ListInput) => Promise<ListInput>;

/** What one `perPage: false` call answers. */
const everyRow = (key: string, input: ListInput, rows: unknown[]) => ({
  [key]: rows,
  pagination: { total: rows.length, page: input.pagination.page, perPage: false, hasMore: false },
});

/**
 * Every row of a list, in requests of `pageSize` rows, in the order one unbounded call returns them. A
 * list that fits in one page is one request, answered in the Platform's own order.
 *
 * A longer list is read by `createdAt`, which never changes, so a row written during the read lands
 * after the pages already read instead of shifting them; a row read twice keeps its newest copy. The rows
 * are then sorted into the order the caller asked for. Without `order` (dataset versions), the Platform's
 * order is kept. A row that leaves the list during the read (deleted, or edited so that it no longer
 * matches a filter) can still shift the pages after it: the Platform's lists page by offset.
 */
async function readAll(send: Handler, key: string, input: ListInput, pageSize: number, order?: ListOrder, pin?: Pin) {
  type Page = Record<string, unknown> & { pagination: { hasMore: boolean } };
  const sortBy = order && resolveListOrderBy(input.orderBy, order.fields, order.default);
  const first = (await send([{ ...input, pagination: { page: 0, perPage: pageSize } }])) as Page;
  if (!first.pagination.hasMore) return first[key] as unknown[];
  if (pin) input = await pin(input);
  const rows = new Map<string, { id: string }>();
  for (let page = 0; ; page++) {
    const result = (await send([
      {
        ...input,
        ...(order && { orderBy: { field: 'createdAt', direction: 'ASC' } }),
        pagination: { page, perPage: pageSize },
      },
    ])) as Page;
    const pageRows = result[key] as Array<{ id: string }>;
    for (const row of pageRows) rows.set(row.id, row);
    if (!result.pagination.hasMore || pageRows.length === 0) break;
  }
  const all = [...rows.values()];
  if (sortBy) all.sort(compareByField(sortBy.field as 'id', sortBy.direction));
  return all;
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

/**
 * Sends large deletes in chunks, one after another. Each chunk creates one dataset version, so deleting N
 * chunks creates N versions. Resolves to nothing, as a local store does.
 */
async function batchDeleteItems(transport: Transport, limits: ChunkLimits, input: BatchDeleteItemsInput) {
  for (const chunk of planChunks(input.itemIds, limits)) {
    try {
      const itemIds = input.itemIds.slice(chunk.start, chunk.end);
      await transport.request('datasets', 'batchDeleteItems', [{ ...input, itemIds }]);
    } catch (error) {
      if (chunk.start === 0) throw error;
      throw new PlatformDatasetsStorageBatchError({
        operation: 'batchDeleteItems',
        savedItems: chunk.start,
        totalItems: input.itemIds.length,
        // A repeat can add a dataset version.
        retrySafe: false,
        cause: error instanceof Error ? error : new Error(String(error)),
      });
    }
  }
}

// Conflict indexes refer to the chunk; callers sent the whole list.
function withGlobalIndexes(error: unknown, offset: number): unknown {
  if (offset === 0 || !(error instanceof DatasetItemIdentityConflictError)) return error;
  return new DatasetItemIdentityConflictError(error.conflicts.map(c => ({ ...c, index: c.index + offset })));
}
