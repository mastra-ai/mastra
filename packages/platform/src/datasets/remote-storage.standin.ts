// SPIKE (platform datasets storage, step 1): test-only stand-in for the Platform's datasets-storage
// route. Implements the agreed contract over a real Mastra store so the client can be proven without
// the Platform.
import { appendFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { serve } from '@hono/node-server';
import { MastraError } from '@mastra/core/error';
import type { MastraCompositeStore } from '@mastra/core/storage';
import { Hono } from 'hono';
import { datasetsOperations, encode, experimentsOperations, readOperations } from './remote-storage';

const REQUEST_DATE_KEYS = ['startedAt', 'completedAt'] as const;
const TENANCY_KEYS = ['organizationId', 'projectId'] as const;
const WRITES_WITH_TENANCY = new Set([
  'createDataset',
  'updateDataset',
  'addItem',
  'updateItem',
  'batchInsertItems',
  'createExperiment',
  'updateExperiment',
  'addExperimentResult',
  'upsertExperimentResult',
  'updateExperimentResult',
]);

function reviveArgs(args: unknown[]): unknown[] {
  return args.map(arg => {
    if (!arg || typeof arg !== 'object' || Array.isArray(arg)) return arg;
    const record = arg as Record<string, unknown>;
    for (const key of REQUEST_DATE_KEYS) {
      const value = record[key] as { __date?: unknown } | undefined;
      if (value && typeof value === 'object' && typeof value.__date === 'string') {
        record[key] = new Date(value.__date);
      }
    }
    return record;
  });
}

function hasTenancy(value: unknown): boolean {
  if (!value || typeof value !== 'object') return false;
  return TENANCY_KEYS.some(key => (value as Record<string, unknown>)[key] != null);
}

function tenancyError(): MastraError {
  return new MastraError({
    id: 'UNSUPPORTED_TENANCY_FILTERS',
    text: 'The Platform project is the tenant; organizationId/projectId are not accepted',
    domain: 'STORAGE',
    category: 'USER',
  });
}

export function errorResponse(error: unknown): { status: 400 | 404 | 409 | 500; body: Record<string, unknown> } {
  if (error instanceof MastraError) {
    const status =
      error.category === 'USER'
        ? error.id.endsWith('_NOT_FOUND')
          ? 404
          : error.id.includes('CONFLICT')
            ? 409
            : 400
        : 500;
    return {
      status,
      body: {
        name: 'MastraError',
        id: error.id,
        category: error.category,
        domain: error.domain,
        detail: error.message,
        details: error.details ?? {},
        // DatasetItemIdentityConflictError carries its conflicts outside `details`; Studio returns them on 409.
        ...('conflicts' in error ? { conflicts: error.conflicts } : {}),
      },
    };
  }
  const err = error instanceof Error ? error : new Error(String(error));
  const status =
    err.name === 'SchemaValidationError' || err.name === 'SchemaUpdateValidationError'
      ? 400
      : /not found/i.test(err.message)
        ? 404
        : 500;
  // Only the named fields of the two schema errors go back; other errors (e.g. pg's) carry internals.
  const fields = err as Error & { field?: unknown; errors?: unknown; failingItems?: unknown };
  const extra =
    err.name === 'SchemaValidationError'
      ? { field: fields.field, errors: fields.errors }
      : err.name === 'SchemaUpdateValidationError'
        ? { failingItems: fields.failingItems }
        : {};
  return { status, body: { name: err.name, detail: err.message, ...extra } };
}

export interface StandinOptions {
  storage: MastraCompositeStore;
  /** Bearer token that may only read; writes answer 403 problem+json, as the Platform's API layer does. */
  readOnlyToken?: string;
  /** Accept organizationId/projectId (to check the transport carries them); the Platform rejects them. */
  allowTenancy?: boolean;
  /** JSONL request/response log. Defaults to PLATFORM_DATASETS_STANDIN_LOG. */
  logFile?: string;
}

export function createStandinApp({ storage, readOnlyToken, allowTenancy, logFile }: StandinOptions) {
  const log = logFile ?? process.env.PLATFORM_DATASETS_STANDIN_LOG;
  const allowed = {
    datasets: new Set<string>(datasetsOperations),
    experiments: new Set<string>(experimentsOperations),
  };
  const app = new Hono();

  app.post('/v1/server/projects/:projectId/datasets-storage/operations/:op', async c => {
    const opName = c.req.param('op');
    const rawBody = await c.req.text();
    const respond = (status: number, payload: unknown, contentType = 'application/json') => {
      const text = encode(payload);
      if (log) {
        appendFileSync(
          log,
          `${JSON.stringify({ ts: new Date().toISOString(), op: opName, status, request: JSON.parse(rawBody || 'null'), response: JSON.parse(text) })}\n`,
        );
      }
      return new Response(text, { status, headers: { 'content-type': contentType } });
    };

    const auth = c.req.header('authorization');
    if (!auth?.startsWith('Bearer ')) {
      return respond(401, { title: 'Unauthorized', status: 401 }, 'application/problem+json');
    }

    const [domain, op] = opName.split('.', 2) as [string, string | undefined];
    if ((domain !== 'datasets' && domain !== 'experiments') || !op || !allowed[domain].has(op)) {
      return respond(404, { name: 'UnknownOperation', detail: 'Datasets storage operation not found' });
    }
    if (readOnlyToken && auth === `Bearer ${readOnlyToken}` && !readOperations.has(op)) {
      return respond(
        403,
        { title: 'Forbidden', status: 403, detail: 'Your role has read-only access' },
        'application/problem+json',
      );
    }

    try {
      const { args } = JSON.parse(rawBody) as { args: unknown[] };
      if (!Array.isArray(args))
        throw new MastraError({
          id: 'INVALID_ARGS',
          text: 'args must be an array',
          domain: 'STORAGE',
          category: 'USER',
        });
      const input = args[0] as Record<string, unknown> | undefined;
      if (!allowTenancy && (hasTenancy(input?.filters) || (WRITES_WITH_TENANCY.has(op) && hasTenancy(input))))
        throw tenancyError();

      const store = await storage.getStore(domain);
      if (!store) throw new Error(`Stand-in has no ${domain} store`);
      const method = (store as unknown as Record<string, (...a: unknown[]) => Promise<unknown>>)[op]!;
      const result = await method.apply(store, reviveArgs(args));
      return respond(200, { result: result ?? null });
    } catch (error) {
      const { status, body } = errorResponse(error);
      return respond(status, body);
    }
  });

  return app;
}

export async function startStandin(options: StandinOptions & { port?: number }) {
  const app = createStandinApp(options);
  const server = serve({ fetch: app.fetch, port: options.port ?? 0, hostname: '127.0.0.1' });
  await new Promise<void>(resolve => server.once('listening', () => resolve()));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    close: () => new Promise<void>(resolve => server.close(() => resolve())),
  };
}
