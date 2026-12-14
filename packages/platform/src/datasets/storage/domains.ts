import {
  DatasetItemIdentityConflictError,
  DatasetsStorage,
  ExperimentsStorage,
  validateDatasetItemPayloadSerialization,
} from '@mastra/core/storage';
import type { BatchInsertItemsInput, DatasetItem, DatasetRecord } from '@mastra/core/storage';
import { DEFAULT_API_URL, env, envAccessToken, tokenProjectId } from '../../project-credentials';
import {
  isOutcomeUnknown,
  markOutcomeUnknown,
  PlatformDatasetsStorageBatchError,
  PlatformDatasetsStorageError,
} from './errors';
import { datasetsOperations, experimentsOperations } from './operations';
import type { Operation, StorageDomainName } from './operations';
import { Transport } from './transport';
import type { RetryPolicy, TransportOptions } from './transport';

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

/** Options for `DatasetsPlatform` and `ExperimentsPlatform`. Each falls back to the environment, as `MastraProject` does. */
export interface PlatformStorageDomainOptions {
  /**
   * Platform access token, organization API key, or `mastra auth login` session token. Falls back to
   * `MASTRA_PLATFORM_ACCESS_TOKEN`, then `MASTRA_PLATFORM_SECRET_KEY`.
   */
  accessToken?: string;
  /**
   * Mastra Platform project ID. Falls back to `MASTRA_PROJECT_ID`, then to the project a project
   * access token was issued for.
   */
  projectId?: string;
  /**
   * Organization to act in. Needed with a user session token; organization API keys and project
   * tokens already carry it. Falls back to `MASTRA_ORG_ID`.
   */
  organizationId?: string;
  /** Platform API URL. Falls back to `MASTRA_PLATFORM_API_URL`, then `https://platform.mastra.ai`. */
  apiUrl?: string;
  fetch?: typeof fetch;
}

/** @internal Test-only knobs, not part of the public options type. */
export interface InternalStorageDomainOptions extends PlatformStorageDomainOptions {
  retry?: Partial<RetryPolicy>;
  chunk?: Partial<ChunkLimits>;
}

function createTransport(className: string, options: InternalStorageDomainOptions): Transport {
  const accessToken = options.accessToken ?? envAccessToken();
  if (!accessToken) {
    throw new Error(`${className}: accessToken is required. Pass it or set MASTRA_PLATFORM_ACCESS_TOKEN`);
  }
  const projectId = options.projectId ?? env('MASTRA_PROJECT_ID') ?? tokenProjectId(accessToken);
  if (!projectId) {
    throw new Error(
      `${className}: projectId is required. Pass it, set MASTRA_PROJECT_ID, or use a project access token`,
    );
  }
  const transportOptions: TransportOptions = {
    accessToken,
    projectId,
    apiUrl: options.apiUrl ?? env('MASTRA_PLATFORM_API_URL') ?? DEFAULT_API_URL,
    organizationId: options.organizationId ?? env('MASTRA_ORG_ID'),
    fetch: options.fetch,
    retry: options.retry,
  };
  return new Transport(transportOptions);
}

/**
 * A Mastra Platform project's datasets as a storage domain for your own Mastra. Add it to a
 * `MastraCompositeStore` together with `ExperimentsPlatform`: your app's datasets manager, experiment
 * runner (including `startExperiment`) and local Studio then read and write the project's rows, while
 * everything else stays in your default store.
 *
 * Always add both domains: experiment rows reference dataset ids and versions, so they must live in
 * the same project.
 *
 * A large `batchInsertItems` is sent in chunks of up to 500 items or 4 MiB, each creating one dataset
 * version. Platform failures throw `PlatformDatasetsStorageError`.
 *
 * @example
 * ```ts
 * import { DatasetsPlatform, ExperimentsPlatform } from '@mastra/platform';
 *
 * export const mastra = new Mastra({
 *   storage: new MastraCompositeStore({
 *     id: 'storage',
 *     default: new LibSQLStore({ id: 'local', url: 'file:./mastra.db' }),
 *     domains: { datasets: new DatasetsPlatform(), experiments: new ExperimentsPlatform() },
 *   }),
 * });
 * ```
 */
export class DatasetsPlatform extends DatasetsStorage {
  constructor(options: PlatformStorageDomainOptions = {}) {
    super();
    const internal: InternalStorageDomainOptions = options;
    const transport = createTransport('DatasetsPlatform', internal);
    const limits: ChunkLimits = { ...DEFAULT_CHUNK_LIMITS, ...internal.chunk };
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

/**
 * A Mastra Platform project's experiments as a storage domain for your own Mastra. Add it to a
 * `MastraCompositeStore` together with `DatasetsPlatform`; see `DatasetsPlatform` for an example.
 *
 * Always add both domains: experiment rows reference dataset ids and versions, so they must live in
 * the same project.
 */
export class ExperimentsPlatform extends ExperimentsStorage {
  constructor(options: PlatformStorageDomainOptions = {}) {
    super();
    const transport = createTransport('ExperimentsPlatform', options);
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
  if (chunks.length === 1) return insertChunk(transport, input);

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
      result = await insertChunk(transport, { ...input, items: input.items.slice(chunk.start, chunk.end) });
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

// Core answers one item per item sent, in order. Any other count doesn't say what was saved.
async function insertChunk(transport: Transport, input: BatchInsertItemsInput): Promise<DatasetItem[]> {
  const result = (await transport.request('datasets', 'batchInsertItems', [input])) as DatasetItem[];
  if (result.length === input.items.length) return result;
  throw markOutcomeUnknown(
    new PlatformDatasetsStorageError({
      id: 'DATASETS_STORAGE_HTTP_ERROR',
      category: 'THIRD_PARTY',
      operation: 'datasets.batchInsertItems',
      status: 200,
      retrySafe: false,
      attempts: 1,
      text: `The Mastra Platform answered \`datasets.batchInsertItems\` with ${result.length} items for ${input.items.length} sent. A write may have been applied.`,
    }),
  );
}

// Conflict indexes refer to the chunk; callers sent the whole list.
function withGlobalIndexes(error: unknown, offset: number): unknown {
  if (offset === 0 || !(error instanceof DatasetItemIdentityConflictError)) return error;
  const global = new DatasetItemIdentityConflictError(error.conflicts.map(c => ({ ...c, index: c.index + offset })));
  return isOutcomeUnknown(error) ? markOutcomeUnknown(global) : global;
}
