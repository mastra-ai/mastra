// SPIKE (platform datasets storage, step 1): throwaway client that forwards the public
// DatasetsStorage / ExperimentsStorage methods to the Platform's datasets-storage route.
import { appendFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { MastraError } from '@mastra/core/error';
import type { ErrorCategory, ErrorDomain } from '@mastra/core/error';
import { DatasetsStorage, ExperimentsStorage } from '@mastra/core/storage';
import type { StorageDomain } from '@mastra/core/storage';
import { validateDatasetItemPayloadSerialization } from './remote-storage-serialization';

export const datasetsOperations = [
  'getDatasetById',
  'listDatasets',
  'listItems',
  'getItemById',
  'getItemsByVersion',
  'getItemHistory',
  'listDatasetVersions',
  'createDataset',
  'updateDataset',
  'deleteDataset',
  'addItem',
  'updateItem',
  'deleteItem',
  'purgeItem',
  'batchInsertItems',
  'batchDeleteItems',
  'createDatasetVersion',
] as const satisfies readonly (keyof DatasetsStorage)[];

export const experimentsOperations = [
  'getExperimentById',
  'listExperiments',
  'getExperimentResultById',
  'listExperimentResults',
  'getReviewSummary',
  'createExperiment',
  'updateExperiment',
  'deleteExperiment',
  'addExperimentResult',
  'upsertExperimentResult',
  'updateExperimentResult',
  'deleteExperimentResults',
] as const satisfies readonly (keyof ExperimentsStorage)[];

const voidOperations = new Set<string>([
  'deleteDataset',
  'deleteItem',
  'purgeItem',
  'batchDeleteItems',
  'deleteExperiment',
  'deleteExperimentResults',
]);

export const readOperations = new Set<string>([
  'getDatasetById',
  'listDatasets',
  'listItems',
  'getItemById',
  'getItemsByVersion',
  'getItemHistory',
  'listDatasetVersions',
  'getExperimentById',
  'listExperiments',
  'getExperimentResultById',
  'listExperimentResults',
  'getReviewSummary',
]);

// Fails to compile when a public domain method is neither forwarded nor inherited from StorageDomain.
type Unforwarded<S, Ops extends readonly string[]> = Exclude<keyof S, keyof StorageDomain | Ops[number]>;
const operationsAreExhaustive: [
  Unforwarded<DatasetsStorage, typeof datasetsOperations>,
  Unforwarded<ExperimentsStorage, typeof experimentsOperations>,
] extends [never, never]
  ? true
  : never = true;
void operationsAreExhaustive;

// ---------------------------------------------------------------------------
// Wire encoding
// ---------------------------------------------------------------------------

export function encode(value: unknown): string {
  return JSON.stringify(value, function (key, item: unknown) {
    const original: unknown = key ? (this as Record<string, unknown>)[key] : item;
    return original instanceof Date ? { __date: original.toISOString() } : item;
  });
}

const RECORD_DATE_KEYS = ['createdAt', 'updatedAt', 'startedAt', 'completedAt'] as const;
const LIST_KEYS = ['datasets', 'items', 'versions', 'experiments', 'results'] as const;

function isDateMarker(value: unknown): value is { __date: string } {
  return (
    !!value &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    Object.keys(value).length === 1 &&
    typeof (value as { __date?: unknown }).__date === 'string'
  );
}

function reviveRecord(value: unknown): unknown {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return value;
  const record = value as Record<string, unknown>;
  for (const key of RECORD_DATE_KEYS) {
    const field = record[key];
    if (isDateMarker(field)) record[key] = new Date(field.__date);
  }
  return record;
}

/**
 * Revives `{ __date }` markers only in the known date fields of records: the result itself, elements of
 * an array result, and elements of a list output's record arrays. User JSON (input, groundTruth, output,
 * metadata, ...) is never touched, even when it literally contains `{ "__date": ... }`.
 */
export function reviveResult(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(reviveRecord);
  if (!value || typeof value !== 'object') return value;
  const record = reviveRecord(value) as Record<string, unknown>;
  for (const key of LIST_KEYS) {
    if (Array.isArray(record[key])) record[key] = (record[key] as unknown[]).map(reviveRecord);
  }
  return record;
}

/** Rebuilds the error the server threw from a §3.1 error body. */
export function errorFromBody(status: number, body: Record<string, unknown> | undefined, text: string): Error {
  const detail = typeof body?.detail === 'string' ? body.detail : undefined;
  if (body?.name === 'MastraError' && typeof body.id === 'string') {
    return Object.assign(
      new MastraError({
        id: body.id as Uppercase<string>,
        text: detail ?? body.id,
        domain: (body.domain as ErrorDomain) ?? 'STORAGE',
        category: (body.category as ErrorCategory) ?? 'SYSTEM',
        details: (body.details as MastraError['details']) ?? {},
      }),
      { status, ...(Array.isArray(body.conflicts) ? { conflicts: body.conflicts } : {}) },
    );
  }
  if (body?.name === 'UnknownOperation') {
    return Object.assign(new Error(`Platform doesn't support this datasets storage operation yet: ${detail ?? ''}`), {
      status,
      name: 'UnknownOperation',
    });
  }
  if (typeof body?.name === 'string' && detail !== undefined) {
    // A plain Error from the store or the base class: same name, message and own properties.
    const { name, detail: _detail, ...props } = body;
    const error = Object.assign(new Error(detail), props, { status });
    error.name = name;
    return error;
  }
  // Auth layer (problem+json) and gateways: surface as a transport error with the status.
  const message =
    (typeof body?.detail === 'string' && body.detail) ||
    (typeof body?.title === 'string' && body.title) ||
    text ||
    `HTTP ${status}`;
  return Object.assign(new Error(`Platform datasets storage request failed (${status}): ${message}`), {
    status,
    name: 'PlatformDatasetsStorageError',
  });
}

// ---------------------------------------------------------------------------
// Tracing (MASTRA_DATASETS_STORAGE_TRACE=<file>)
// ---------------------------------------------------------------------------

interface TraceEntry {
  ts: string;
  domain: string;
  op: string;
  ms: number;
  status: number;
  reqBytes: number;
  resBytes: number;
}

const traceEntries: TraceEntry[] = [];
let traceSummaryRegistered = false;

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  return sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)]!;
}

export function traceSummary(entries: readonly TraceEntry[] = traceEntries) {
  const byOp = new Map<string, TraceEntry[]>();
  for (const entry of entries) {
    const key = `${entry.domain}.${entry.op}`;
    byOp.set(key, [...(byOp.get(key) ?? []), entry]);
  }
  return [...byOp.entries()]
    .map(([op, list]) => {
      const ms = list.map(e => e.ms).sort((a, b) => a - b);
      return {
        op,
        count: list.length,
        p50: Math.round(percentile(ms, 50)),
        p95: Math.round(percentile(ms, 95)),
        max: Math.round(ms[ms.length - 1] ?? 0),
        maxResBytes: Math.max(...list.map(e => e.resBytes)),
        maxReqBytes: Math.max(...list.map(e => e.reqBytes)),
        errors: list.filter(e => e.status >= 400).length,
      };
    })
    .sort((a, b) => b.count - a.count);
}

export function resetTrace() {
  traceEntries.length = 0;
}

function trace(entry: TraceEntry) {
  const file = process.env.MASTRA_DATASETS_STORAGE_TRACE;
  if (!file) return;
  traceEntries.push(entry);
  appendFileSync(file, `${JSON.stringify(entry)}\n`);
  if (!traceSummaryRegistered) {
    traceSummaryRegistered = true;
    process.on('exit', () => {
      console.info(`[datasets-storage trace] ${traceEntries.length} calls`);
      console.table(traceSummary());
    });
  }
}

// ---------------------------------------------------------------------------
// Transport
// ---------------------------------------------------------------------------

let coreVersion = 'unknown';
try {
  coreVersion = (createRequire(import.meta.url)('@mastra/core/package.json') as { version: string }).version;
} catch {
  // Informational header only.
}

type PlatformAccessToken = string | (() => string | Promise<string>);

export interface RemoteDatasetsStorageOptions {
  apiUrl?: string;
  projectId?: string;
  accessToken?: PlatformAccessToken;
  organizationId?: string;
  fetch?: typeof fetch;
}

class Transport {
  readonly #endpoint: string;
  readonly #token: PlatformAccessToken;
  readonly #organizationId?: string;
  readonly #fetch: typeof fetch;

  constructor(options: RemoteDatasetsStorageOptions) {
    const apiUrl = (options.apiUrl ?? process.env.MASTRA_PLATFORM_API_URL ?? 'https://platform.mastra.ai').replace(
      /\/+$/,
      '',
    );
    const projectId = options.projectId ?? process.env.MASTRA_PROJECT_ID;
    const token = options.accessToken ?? process.env.MASTRA_PLATFORM_ACCESS_TOKEN;
    if (!projectId) throw new Error('Remote datasets storage: projectId is required (or set MASTRA_PROJECT_ID)');
    if (!token) {
      throw new Error('Remote datasets storage: accessToken is required (or set MASTRA_PLATFORM_ACCESS_TOKEN)');
    }
    this.#endpoint = `${apiUrl}/v1/server/projects/${encodeURIComponent(projectId)}/datasets-storage`;
    this.#token = token;
    this.#organizationId = options.organizationId;
    this.#fetch = options.fetch ?? fetch;
  }

  async request(domain: 'datasets' | 'experiments', op: string, args: unknown[]): Promise<unknown> {
    const token = typeof this.#token === 'function' ? await this.#token() : this.#token;
    const body = encode({ args });
    const started = performance.now();
    let status = 0;
    let bytesOut = 0;
    try {
      const response = await this.#fetch(`${this.#endpoint}/operations/${domain}.${op}`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${token}`,
          'content-type': 'application/json',
          'x-mastra-core-version': coreVersion,
          ...(this.#organizationId ? { 'x-organization-id': this.#organizationId } : {}),
        },
        body,
        signal: AbortSignal.timeout(30_000),
      });
      status = response.status;
      const text = await response.text();
      bytesOut = text.length;
      let parsed: Record<string, unknown> | undefined;
      try {
        const json: unknown = text ? JSON.parse(text) : undefined;
        if (json && typeof json === 'object') parsed = json as Record<string, unknown>;
      } catch {
        // Gateways can return non-JSON error pages.
      }
      if (!response.ok) throw errorFromBody(response.status, parsed, text);
      // The wire answers null for void methods; callers (and the suites) expect undefined.
      return voidOperations.has(op) ? undefined : reviveResult(parsed?.result ?? null);
    } finally {
      trace({
        ts: new Date().toISOString(),
        domain,
        op,
        ms: performance.now() - started,
        status,
        reqBytes: body.length,
        resBytes: bytesOut,
      });
    }
  }
}

function forward<T extends DatasetsStorage | ExperimentsStorage>(
  target: T,
  transport: Transport,
  domain: 'datasets' | 'experiments',
  operations: readonly string[],
  validate?: (op: string, args: unknown[]) => void,
): T {
  return new Proxy(target, {
    get(t, key) {
      if (typeof key === 'string' && operations.includes(key)) {
        return async (...args: unknown[]) => {
          validate?.(key, args);
          return transport.request(domain, key, args);
        };
      }
      const value: unknown = Reflect.get(t, key, t);
      return typeof value === 'function' ? value.bind(t) : value;
    },
  });
}

function validateItemPayloads(op: string, args: unknown[]) {
  const input = args[0] as Record<string, unknown>;
  if (op === 'addItem') {
    const { datasetId: _d, filters: _f, ...item } = input;
    validateDatasetItemPayloadSerialization(item, 'items[0]');
  } else if (op === 'updateItem') {
    const { id: _i, datasetId: _d, filters: _f, ...payload } = input;
    validateDatasetItemPayloadSerialization(payload, 'item');
  } else if (op === 'batchInsertItems') {
    for (const [index, item] of (input.items as Record<string, unknown>[]).entries()) {
      validateDatasetItemPayloadSerialization(item, `items[${index}]`);
    }
  }
}

const notUsed = (): never => {
  throw new Error('Remote datasets storage: not used, calls are forwarded at the public method level');
};

export class RemoteDatasetsStorage extends DatasetsStorage {
  constructor(transport: Transport) {
    super();
    return forward(this, transport, 'datasets', datasetsOperations, validateItemPayloads);
  }

  override async init(): Promise<void> {}
  override async dangerouslyClearAll(): Promise<void> {
    throw new Error('Remote datasets storage: dangerouslyClearAll is not available; the Platform owns this data');
  }

  createDataset: DatasetsStorage['createDataset'] = notUsed as never;
  getDatasetById: DatasetsStorage['getDatasetById'] = notUsed as never;
  deleteDataset: DatasetsStorage['deleteDataset'] = notUsed as never;
  listDatasets: DatasetsStorage['listDatasets'] = notUsed as never;
  listItems: DatasetsStorage['listItems'] = notUsed as never;
  getItemById: DatasetsStorage['getItemById'] = notUsed as never;
  getItemsByVersion: DatasetsStorage['getItemsByVersion'] = notUsed as never;
  getItemHistory: DatasetsStorage['getItemHistory'] = notUsed as never;
  createDatasetVersion: DatasetsStorage['createDatasetVersion'] = notUsed as never;
  listDatasetVersions: DatasetsStorage['listDatasetVersions'] = notUsed as never;
  protected _doUpdateDataset = notUsed;
  protected _doAddItem = notUsed;
  protected _doUpdateItem = notUsed;
  protected _doDeleteItem = notUsed;
  protected _doPurgeItem = notUsed;
  protected _doBatchInsertItems = notUsed;
  protected _doBatchDeleteItems = notUsed;
}

export class RemoteExperimentsStorage extends ExperimentsStorage {
  constructor(transport: Transport) {
    super();
    return forward(this, transport, 'experiments', experimentsOperations);
  }

  override async init(): Promise<void> {}
  override async dangerouslyClearAll(): Promise<void> {
    throw new Error('Remote experiments storage: dangerouslyClearAll is not available; the Platform owns this data');
  }

  createExperiment: ExperimentsStorage['createExperiment'] = notUsed as never;
  updateExperiment: ExperimentsStorage['updateExperiment'] = notUsed as never;
  getExperimentById: ExperimentsStorage['getExperimentById'] = notUsed as never;
  listExperiments: ExperimentsStorage['listExperiments'] = notUsed as never;
  deleteExperiment: ExperimentsStorage['deleteExperiment'] = notUsed as never;
  addExperimentResult: ExperimentsStorage['addExperimentResult'] = notUsed as never;
  upsertExperimentResult: ExperimentsStorage['upsertExperimentResult'] = notUsed as never;
  updateExperimentResult: ExperimentsStorage['updateExperimentResult'] = notUsed as never;
  getExperimentResultById: ExperimentsStorage['getExperimentResultById'] = notUsed as never;
  listExperimentResults: ExperimentsStorage['listExperimentResults'] = notUsed as never;
  deleteExperimentResults: ExperimentsStorage['deleteExperimentResults'] = notUsed as never;
  getReviewSummary: ExperimentsStorage['getReviewSummary'] = notUsed as never;
}

export function createRemoteDatasetsStorage(options: RemoteDatasetsStorageOptions = {}) {
  const transport = new Transport(options);
  return {
    datasets: new RemoteDatasetsStorage(transport),
    experiments: new RemoteExperimentsStorage(transport),
  };
}
