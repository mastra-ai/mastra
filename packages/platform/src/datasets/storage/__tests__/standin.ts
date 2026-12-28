// Test-only stand-in for the Platform's datasets-storage route (mastra-ai/platform#7042,
// `servers/managed-agents/src/datasets/storage-{operations,route}.ts` and the API's
// `createManagedDatasetsStorageRouter`). It runs operations on a real Mastra store and mirrors the
// route's contract: argument decoding, result encoding, error bodies, project-database states and
// problem+json answers from the API layer. Faults can be injected per request.
import type { IncomingMessage } from 'node:http';
import type { AddressInfo } from 'node:net';
import { setTimeout as sleep } from 'node:timers/promises';
import { serve } from '@hono/node-server';
import { MastraError } from '@mastra/core/error';
import { DatasetItemIdentityConflictError, InMemoryStore } from '@mastra/core/storage';
import type { MastraCompositeStore } from '@mastra/core/storage';
import { Hono } from 'hono';
import type { Context } from 'hono';

const DATASETS = [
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
];
const EXPERIMENTS = [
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
];
// `DATASETS_STORAGE_READ_OPERATIONS` from `@platform/auth`.
const READ_OPERATIONS = new Set([
  'datasets.getDatasetById',
  'datasets.listDatasets',
  'datasets.listItems',
  'datasets.getItemById',
  'datasets.getItemsByVersion',
  'datasets.getItemHistory',
  'datasets.listDatasetVersions',
  'experiments.getExperimentById',
  'experiments.listExperiments',
  'experiments.getExperimentResultById',
  'experiments.listExperimentResults',
  'experiments.getReviewSummary',
]);

const DATE_FIELDS = new Set(['startedAt', 'completedAt']);
const isDateMarker = (value: unknown): value is { __date: string } =>
  !!value &&
  typeof value === 'object' &&
  Object.keys(value).length === 1 &&
  typeof (value as { __date?: unknown }).__date === 'string';

function decodeArgs(args: unknown[]): unknown[] {
  return args.map(arg =>
    arg && typeof arg === 'object' && !Array.isArray(arg)
      ? Object.fromEntries(
          Object.entries(arg).map(([key, field]) => [
            key,
            DATE_FIELDS.has(key) && isDateMarker(field) ? new Date(field.__date) : field,
          ]),
        )
      : arg,
  );
}

function encodeResult(value: unknown): string {
  return JSON.stringify({ result: value ?? null }, function (key, item: unknown) {
    const original: unknown = key ? (this as Record<string, unknown>)[key] : item;
    return original instanceof Date ? { __date: original.toISOString() } : item;
  });
}

interface ErrorBody {
  name: string;
  id?: string;
  detail: string;
  [key: string]: unknown;
}

class StorageOperationError extends Error {
  constructor(
    readonly status: number,
    readonly body: ErrorBody,
    readonly retryAfterSeconds?: number,
  ) {
    super(body.detail);
  }
}

const hasTenancy = (value: unknown) =>
  !!value &&
  typeof value === 'object' &&
  ((value as { organizationId?: unknown }).organizationId != null ||
    (value as { projectId?: unknown }).projectId != null);

const SCHEMA_ERROR_FIELDS: Record<string, string[]> = {
  SchemaValidationError: ['field', 'errors'],
  SchemaUpdateValidationError: ['failingItems'],
};
const CORE_NOT_FOUND = /^(Dataset|Item|Experiment|Experiment result) not found: /;

function storageErrorResponse(error: unknown): { status: number; body: ErrorBody; retryAfterSeconds?: number } {
  if (error instanceof StorageOperationError)
    return { status: error.status, body: error.body, retryAfterSeconds: error.retryAfterSeconds };
  if (error instanceof MastraError && error.category === 'USER') {
    return {
      status: error.id.endsWith('_NOT_FOUND') ? 404 : error.id.includes('CONFLICT') ? 409 : 400,
      body: {
        name: 'MastraError',
        id: error.id,
        category: error.category,
        domain: error.domain,
        detail: error.message,
        ...(error.details && { details: error.details }),
        ...(error instanceof DatasetItemIdentityConflictError && { conflicts: error.conflicts }),
      },
    };
  }
  if (error instanceof Error && error.name in SCHEMA_ERROR_FIELDS) {
    const own = error as unknown as Record<string, unknown>;
    return {
      status: 400,
      body: {
        name: error.name,
        detail: error.message,
        ...Object.fromEntries(SCHEMA_ERROR_FIELDS[error.name]!.map(field => [field, own[field]])),
      },
    };
  }
  if (error instanceof Error && error.name === 'Error' && CORE_NOT_FOUND.test(error.message))
    return { status: 404, body: { name: 'Error', detail: error.message } };
  return {
    status: 500,
    body: { name: 'InternalError', id: 'DATASETS_STORAGE_INTERNAL', detail: 'Internal Server Error' },
  };
}

const problem = (status: number, title: string, detail: string) =>
  new Response(JSON.stringify({ type: title.toLowerCase().replace(/ /g, '_'), title, status, detail }), {
    status,
    headers: { 'content-type': 'application/problem+json' },
  });

export interface FaultResponse {
  status: number;
  body?: unknown;
  /** Sent as is instead of `body`, e.g. a gateway's HTML page. */
  text?: string;
  headers?: Record<string, string>;
}

export type Fault =
  /** Answers without running the operation. */
  | { respond: FaultResponse }
  /** Runs the operation (it commits), then answers this instead of the result. */
  | { runThen: FaultResponse }
  /** Runs the operation, then waits this long before answering, past the client's timeout. */
  | { runThenHang: number }
  /**
   * Waits this long before running the operation, past the client's timeout, then runs it (it commits).
   * The real Platform can do this: it doesn't cancel a request the client gave up on.
   */
  | { hangThenRun: number }
  /** Closes the connection without running the operation or answering. */
  | { dropConnection: true };

export type DatabaseState = 'ready' | 'none' | 'provisioning' | 'failed';

export interface StandinOptions {
  storage: MastraCompositeStore;
  /** Bearer token that may only read; writes answer 403 problem+json, as the Platform's API layer does. */
  readOnlyToken?: string;
  /** Accept organizationId/projectId, to check the client carries them; the Platform refuses them. */
  allowTenancy?: boolean;
}

export interface StandinRequest {
  op: string;
  /** 1-based count of requests for this op. */
  attempt: number;
  headers: Record<string, string>;
  body: string;
  status: number;
}

export interface Standin {
  url: string;
  /** Every request, in order. */
  requests: StandinRequest[];
  /** How many times each op ran on the store. */
  runs: Map<string, number>;
  /** The fault for a request, decided per op and attempt. Return `undefined` to run normally. */
  fault: ((op: string, attempt: number) => Fault | undefined) | undefined;
  database: DatabaseState;
  /** Answer every request as the API does when the route isn't mounted for the org. */
  notAvailable: boolean;
  /**
   * Refuse an unbounded read (`perPage: false`, `getItemsByVersion`) of more rows than this with 400
   * `RESULT_TOO_LARGE`, as the Platform does above its cap.
   */
  maxRows: number | undefined;
  /** Resolves once every request has finished, including ones the client stopped waiting for. */
  idle(): Promise<void>;
  reset(): void;
  close(): Promise<void>;
}

export async function startStandin({ storage, readOnlyToken, allowTenancy }: StandinOptions): Promise<Standin> {
  const empty = new InMemoryStore();
  const attempts = new Map<string, number>();
  const app = new Hono<{ Bindings: { incoming: IncomingMessage } }>();
  const inFlight = new Set<Promise<unknown>>();

  const standin: Omit<Standin, 'url' | 'close'> = {
    requests: [],
    runs: new Map(),
    fault: undefined,
    database: 'ready',
    notAvailable: false,
    maxRows: undefined,
    async idle() {
      while (inFlight.size) await Promise.allSettled([...inFlight]);
    },
    reset() {
      this.requests.length = 0;
      this.runs.clear();
      attempts.clear();
      this.fault = undefined;
      this.database = 'ready';
      this.notAvailable = false;
      this.maxRows = undefined;
    },
  };

  app.post('/v1/server/projects/:projectId/datasets-storage/operations/:op', c => {
    const handling = handle(c);
    inFlight.add(handling);
    void handling.finally(() => inFlight.delete(handling));
    return handling;
  });

  async function handle(c: Context<{ Bindings: { incoming: IncomingMessage } }>): Promise<Response> {
    const op = c.req.param('op')!;
    const attempt = (attempts.get(op) ?? 0) + 1;
    attempts.set(op, attempt);
    const body = await c.req.text();
    const record: StandinRequest = { op, attempt, headers: c.req.header(), body, status: 0 };
    standin.requests.push(record);
    const answer = (response: Response) => {
      record.status = response.status;
      return response;
    };

    // API layer: auth, the org gate, permissions.
    const auth = c.req.header('authorization');
    if (!auth?.startsWith('Bearer ')) return answer(problem(401, 'Unauthorized', 'Missing bearer token'));
    if (standin.notAvailable) return answer(problem(404, 'Not Found', 'Datasets storage not found'));
    if (readOnlyToken && auth === `Bearer ${readOnlyToken}` && !READ_OPERATIONS.has(op)) {
      const permission = `${op.split('.')[0]}:write`;
      return answer(problem(403, 'Forbidden', `Missing ${permission}`));
    }

    const fault = standin.fault?.(op, attempt);
    if (fault && 'dropConnection' in fault) {
      c.env.incoming.socket.destroy();
      return answer(new Response(null, { status: 599 }));
    }
    if (fault && 'respond' in fault) return answer(faultResponse(fault.respond));

    // managed-agents route.
    const [domain, name, ...rest] = op.split('.');
    const allowed = domain === 'datasets' ? DATASETS : domain === 'experiments' ? EXPERIMENTS : [];
    if (rest.length || !name || !allowed.includes(name)) {
      return answer(
        c.json(
          {
            name: 'UnknownOperation',
            id: 'DATASETS_STORAGE_OPERATION_UNSUPPORTED',
            detail: `This Platform does not support the datasets storage operation "${op}"`,
          },
          404,
        ),
      );
    }
    try {
      let parsed: { args?: unknown };
      try {
        parsed = JSON.parse(body) as { args?: unknown };
      } catch {
        throw new StorageOperationError(400, { name: 'BadRequest', detail: 'Invalid JSON body' });
      }
      if (!Array.isArray(parsed?.args))
        throw new StorageOperationError(400, { name: 'BadRequest', detail: '`args` must be an array' });
      const args = decodeArgs(parsed.args);
      const [first] = args;
      if (!allowTenancy && (hasTenancy(first) || hasTenancy((first as { filters?: unknown } | undefined)?.filters)))
        throw new StorageOperationError(400, {
          name: 'MastraError',
          id: 'UNSUPPORTED_TENANCY_FILTERS',
          category: 'USER',
          domain: 'STORAGE',
          detail: 'The Platform project is the tenant: organizationId and projectId are not supported here',
        });
      const target = openStorage(READ_OPERATIONS.has(op));
      if (fault && 'hangThenRun' in fault) await sleep(fault.hangThenRun);
      const store = await target.getStore(domain as 'datasets' | 'experiments');
      const method = (store as unknown as Record<string, (...a: unknown[]) => Promise<unknown>>)[name]!;
      standin.runs.set(op, (standin.runs.get(op) ?? 0) + 1);
      const result = await method.apply(store, args);
      const unbounded =
        name === 'getItemsByVersion' ||
        (first as { pagination?: { perPage?: unknown } } | undefined)?.pagination?.perPage === false;
      const rows = Array.isArray(result) ? result : Object.values(result ?? {}).find(Array.isArray);
      if (unbounded && standin.maxRows !== undefined && (rows?.length ?? 0) > standin.maxRows)
        throw new StorageOperationError(400, {
          name: 'MastraError',
          id: 'RESULT_TOO_LARGE',
          category: 'USER',
          domain: 'STORAGE',
          detail: `More than ${standin.maxRows} rows: read them in pages`,
        });

      if (fault && 'runThen' in fault) return answer(faultResponse(fault.runThen));
      if (fault && 'runThenHang' in fault) await sleep(fault.runThenHang);
      return answer(c.body(encodeResult(result), 200, { 'content-type': 'application/json' }));
    } catch (error) {
      const { status, body: errorBody, retryAfterSeconds } = storageErrorResponse(error);
      if (retryAfterSeconds) c.header('retry-after', String(retryAfterSeconds));
      return answer(c.json(errorBody, status as 400));
    }
  }

  function openStorage(read: boolean): MastraCompositeStore | InMemoryStore {
    const database = (detail: string, status: number, id: string, category: string, retryAfterSeconds?: number) =>
      new StorageOperationError(
        status,
        { name: 'MastraError', id, category, domain: 'STORAGE', detail },
        retryAfterSeconds,
      );
    switch (standin.database) {
      case 'ready':
        return storage;
      case 'none':
        if (read) return empty;
        throw database(
          'This project has no database yet. Set up agents for the project in Studio, then retry.',
          409,
          'PROJECT_DATABASE_NOT_SET_UP',
          'USER',
        );
      case 'provisioning':
        throw database("The project's database is being set up.", 503, 'PROJECT_DATABASE_PROVISIONING', 'SYSTEM', 5);
      case 'failed':
        throw database(
          "The project's database could not be set up. Retry the setup in Studio.",
          409,
          'PROJECT_DATABASE_FAILED',
          'USER',
        );
    }
  }

  const server = serve({ fetch: app.fetch, hostname: '127.0.0.1', port: 0 });
  await new Promise<void>(resolve => server.once('listening', () => resolve()));
  const { port } = server.address() as AddressInfo;
  return Object.assign(standin, {
    url: `http://127.0.0.1:${port}`,
    close: () =>
      new Promise<void>((resolve, reject) => {
        // Hung responses would keep the server open.
        (server as unknown as { closeAllConnections?: () => void }).closeAllConnections?.();
        server.close(error => (error ? reject(error) : resolve()));
      }),
  });
}

function faultResponse({ status, body, text, headers }: FaultResponse): Response {
  const isText = text !== undefined;
  return new Response(isText ? text : JSON.stringify(body ?? {}), {
    status,
    headers: { 'content-type': isText ? 'text/html' : 'application/json', ...headers },
  });
}
