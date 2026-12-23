import { MastraClient, MastraClientError } from '@mastra/client-js';
import { z } from 'zod';
import { MastraPlatformError } from '../provisioning/index';
import type { PlatformApi, PlatformEnvironment, PlatformEnvironments } from '../provisioning/index';

/** Observability query endpoints by observability region, e.g. `{ us: 'https://…', eu: 'https://…' }`. */
export type ObservabilityEndpoints = Record<string, string>;

/**
 * Where a project's spans are queried: `us` or `eu`, as the Platform's query service places projects,
 * or a region such as `apac` when the endpoint map names one for the project's exact region.
 */
export type ObservabilityRegion = string;

export type PlatformObservabilitySetupProblem =
  /** No endpoint map was configured, or it has no endpoint for the project's region. */
  | 'missing_endpoint'
  /** The configured endpoint map is malformed or names an unsafe URL. */
  | 'invalid_endpoint'
  /** The project's environment names a region the Platform does not list. */
  | 'unknown_region'
  /** The environments could not tell which one sets the project's region. */
  | 'region_undetermined'
  /** The selected environment is not one of the project's environments. */
  | 'unknown_environment';

/**
 * The project's observability can't be queried as configured. Nothing was sent to an observability
 * endpoint: the SDK never falls back to another region's endpoint.
 */
export class PlatformObservabilitySetupError extends MastraPlatformError {
  constructor(
    message: string,
    readonly problem: PlatformObservabilitySetupProblem,
    readonly region?: string,
  ) {
    super(message, undefined, undefined);
    this.name = 'PlatformObservabilitySetupError';
  }
}

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

function endpointUrl(region: string, value: unknown): string {
  const invalid = (reason: string) =>
    new PlatformObservabilitySetupError(
      `Observability endpoint for region "${region}" ${reason}`,
      'invalid_endpoint',
      region,
    );
  if (typeof value !== 'string' || !value.trim()) throw invalid('must be a URL string');
  let url: URL;
  try {
    url = new URL(value.trim());
  } catch {
    throw invalid('is not a valid URL');
  }
  const loopback = LOOPBACK_HOSTS.has(url.hostname);
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback)) {
    throw invalid('must use https (http is allowed only for localhost)');
  }
  if (url.username || url.password) throw invalid('must not contain credentials');
  if (url.search || url.hash) throw invalid('must not contain a query or fragment');
  return `${url.origin}${url.pathname.replace(/\/+$/, '')}`;
}

/**
 * Validates an observability endpoint map. Keys are observability regions (`us`, `eu`, or an exact
 * region such as `apac`); values are the query service's base URL, without the `/api` prefix.
 */
export function parseObservabilityEndpoints(value: unknown): Record<string, string> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new PlatformObservabilitySetupError(
      'Observability endpoints must be an object keyed by region, e.g. {"us":"https://…"}',
      'invalid_endpoint',
    );
  }
  return Object.fromEntries(
    Object.entries(value).map(([region, url]) => [region.trim().toLowerCase(), endpointUrl(region, url)]),
  );
}

/** The production Platform's observability query endpoints, used when it is the API and none are configured. */
export const PRODUCTION_OBSERVABILITY_ENDPOINTS: Readonly<Record<string, string>> = Object.freeze({
  us: 'https://observability.mastra.ai',
  eu: 'https://observability.eu.mastra.ai',
});

const PRODUCTION_API_ORIGIN = 'https://platform.mastra.ai';

/**
 * The endpoint map passed, else `MASTRA_PLATFORM_OBSERVABILITY_ENDPOINTS` (a JSON object), else the
 * production Platform's endpoints when `apiUrl` is the production Platform. Any other API (staging, a
 * local Platform) has no default: its traces live elsewhere.
 */
export function resolveObservabilityEndpoints(
  option: ObservabilityEndpoints | undefined,
  apiUrl?: string,
): Record<string, string> {
  if (option) return parseObservabilityEndpoints(option);
  const raw = process.env.MASTRA_PLATFORM_OBSERVABILITY_ENDPOINTS?.trim();
  if (!raw) return isProductionApi(apiUrl) ? { ...PRODUCTION_OBSERVABILITY_ENDPOINTS } : {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new PlatformObservabilitySetupError(
      'MASTRA_PLATFORM_OBSERVABILITY_ENDPOINTS must be a JSON object keyed by region',
      'invalid_endpoint',
    );
  }
  return parseObservabilityEndpoints(parsed);
}

function isProductionApi(apiUrl: string | undefined): boolean {
  if (!apiUrl) return false;
  try {
    return new URL(apiUrl).origin === PRODUCTION_API_ORIGIN;
  } catch {
    return false;
  }
}

const SHORTHAND_REGIONS = new Set(['us', 'eu', 'apac']);

/**
 * The environment whose region sets the project's: its production environment, otherwise its oldest.
 * Mirrors the Platform's own choice of where to send a project's spans.
 */
function regionEnvironment(environments: readonly PlatformEnvironment[]): PlatformEnvironment | undefined {
  const production = environments.find(environment => environment.type === 'production');
  if (production || environments.length <= 1) return production ?? environments[0];
  const dated = environments.map(environment => ({ environment, at: Date.parse(String(environment.createdAt)) }));
  if (dated.some(({ at }) => !Number.isFinite(at))) {
    throw new PlatformObservabilitySetupError(
      'The project has no production environment and its environments do not say which is oldest, so its observability region is unknown',
      'region_undetermined',
    );
  }
  return dated.reduce((oldest, next) => (next.at < oldest.at ? next : oldest)).environment;
}

interface RegionList {
  regions: { code: string; observabilityRegion: string }[];
}

/**
 * The project's observability region. Deploys export spans to an endpoint configured for their exact
 * region when the Platform has one (e.g. `apac`), otherwise to the default; the query service places
 * every project in `us` or `eu`. So an endpoint configured for the exact region wins, and otherwise
 * the query service's placement is used. Configure an exact-region endpoint only when the project's
 * deploys export there; the SDK can't tell. Unlike the query service, a region code the Platform
 * doesn't list is refused rather than placed in `us`.
 */
async function projectRegion(
  api: PlatformApi,
  environments: readonly PlatformEnvironment[],
  endpoints: Record<string, string>,
  signal: AbortSignal | undefined,
): Promise<ObservabilityRegion> {
  const environment = regionEnvironment(environments);
  // A project without environments, or whose environment has no region, reports to us.
  const code = typeof environment?.region === 'string' ? environment.region.trim().toLowerCase() : '';
  if (!code) return 'us';
  let observabilityRegion = SHORTHAND_REGIONS.has(code) ? code : undefined;
  if (!observabilityRegion) {
    const { regions } = await api.request<RegionList>('GET', '/v1/regions', undefined, { signal });
    observabilityRegion = regions.find(region => region.code.toLowerCase() === code)?.observabilityRegion.toLowerCase();
  }
  if (!observabilityRegion) {
    throw new PlatformObservabilitySetupError(
      `Environment "${environment?.name}" is in region "${code}", which the Platform does not list`,
      'unknown_region',
      code,
    );
  }
  if (Object.hasOwn(endpoints, observabilityRegion)) return observabilityRegion;
  return observabilityRegion === 'eu' ? 'eu' : 'us';
}

export interface GetObservabilityOptions {
  /**
   * Only show traces and logs from this environment. Omit to read the whole project, including
   * managed agents, which run outside environments. Never changes which region is queried.
   */
  environmentId?: string;
  signal?: AbortSignal;
}

export interface ObservabilityContext {
  api: PlatformApi;
  environments: PlatformEnvironments;
  projectId: string;
  organizationId: string | undefined;
  accessToken: string;
  /** The Platform API the project is on; the production one has default endpoints. */
  apiUrl: string;
  endpoints: ObservabilityEndpoints | undefined;
  fetch: typeof fetch | undefined;
}

/** Resolves a project's observability region and endpoint. Used by `MastraProject.getObservability()`. */
export async function openObservability(
  context: ObservabilityContext,
  { environmentId, signal }: GetObservabilityOptions = {},
): Promise<PlatformObservability> {
  const endpoints = resolveObservabilityEndpoints(context.endpoints, context.apiUrl);
  if (Object.keys(endpoints).length === 0) {
    throw new PlatformObservabilitySetupError(
      'No observability endpoints are configured. Pass observabilityEndpoints or set MASTRA_PLATFORM_OBSERVABILITY_ENDPOINTS',
      'missing_endpoint',
    );
  }
  const environments = await context.environments.list({ signal });
  let environment: { id: string; name: string } | undefined;
  if (environmentId !== undefined) {
    const selected = environments.find(candidate => candidate.id === environmentId);
    if (!selected) {
      throw new PlatformObservabilitySetupError(
        `Environment ${environmentId} is not in project ${context.projectId}`,
        'unknown_environment',
      );
    }
    environment = { id: selected.id, name: selected.name };
  }
  const region = await projectRegion(context.api, environments, endpoints, signal);
  const endpoint = endpoints[region];
  if (!endpoint) {
    throw new PlatformObservabilitySetupError(
      `No observability endpoint is configured for region "${region}", where this project's traces are stored`,
      'missing_endpoint',
      region,
    );
  }
  return new PlatformObservability({ ...context, endpoint, region, environment });
}

// ---------------------------------------------------------------------------
// Records
// ---------------------------------------------------------------------------

export type PlatformTraceStatus = 'success' | 'error' | 'running';

/** A span as a trace timeline shows it: identity, timing, status and error, without payloads. */
export interface PlatformSpanSummary {
  traceId: string;
  spanId: string;
  parentSpanId: string | null;
  name: string;
  spanType: string;
  isEvent: boolean;
  /** ISO timestamp, or null when the service did not record one. */
  startedAt: string | null;
  /** ISO timestamp; null while the span is still running. */
  endedAt: string | null;
  durationMs: number | null;
  status: PlatformTraceStatus;
  error: unknown;
  entityType: string | null;
  entityId: string | null;
  entityName: string | null;
}

/** A trace in a list: its root span plus short previews and context. */
export interface PlatformTraceSummary extends PlatformSpanSummary {
  inputPreview: string | null;
  outputPreview: string | null;
  errorPreview: string | null;
  threadId: string | null;
  resourceId: string | null;
  runId: string | null;
  environment: string | null;
}

/** A single span with its payloads. Inputs and outputs are application data; display them deliberately. */
export interface PlatformSpanDetail extends PlatformSpanSummary {
  input: unknown;
  output: unknown;
  attributes: unknown;
  metadata: unknown;
  threadId: string | null;
  resourceId: string | null;
  runId: string | null;
  environment: string | null;
}

export interface PlatformTraceTimeline {
  traceId: string;
  spans: PlatformSpanSummary[];
}

export type PlatformLogLevel = 'debug' | 'info' | 'warn' | 'error' | 'fatal';

export interface PlatformLogRecord {
  logId: string | null;
  timestamp: string | null;
  level: string;
  message: string;
  data: unknown;
  traceId: string | null;
  spanId: string | null;
  entityName: string | null;
  environment: string | null;
}

/** One score a scorer gave a run or span. */
export interface PlatformScoreRecord {
  scoreId: string | null;
  timestamp: string | null;
  traceId: string | null;
  spanId: string | null;
  scorerId: string;
  scorerName: string | null;
  /** The scorer's value, or null when the service returned none. Scales are the scorer's own. */
  score: number | null;
  reason: string | null;
  entityType: string | null;
  entityName: string | null;
  environment: string | null;
}

export interface PlatformObservabilityPage<T> {
  items: T[];
  /** Zero-based page. */
  page: number;
  perPage: number;
  /** Total matches, when the service reports it. */
  total: number | null;
  hasMore: boolean;
}

// Trace and span IDs are hex in practice; anything else could rewrite the request path.
const idSchema = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/, 'must be a trace or span ID');
const dateInput = z.union([z.date(), z.string().min(1)]);
const pageFields = {
  page: z.number().int().min(0).optional(),
  perPage: z.number().int().min(1).max(100).optional(),
};

const listTracesSchema = z
  .object({
    ...pageFields,
    status: z.enum(['success', 'error', 'running']).optional(),
    startedAfter: dateInput.optional(),
    startedBefore: dateInput.optional(),
    agentId: z.string().min(1).optional(),
    runId: z.string().min(1).optional(),
    threadId: z.string().min(1).optional(),
    resourceId: z.string().min(1).optional(),
    traceId: idSchema.optional(),
    allEnvironments: z.boolean().optional(),
  })
  .strict();

const listLogsSchema = z
  .object({
    ...pageFields,
    level: z.enum(['debug', 'info', 'warn', 'error', 'fatal']).optional(),
    after: dateInput.optional(),
    before: dateInput.optional(),
    traceId: z.string().min(1).optional(),
    runId: z.string().min(1).optional(),
    threadId: z.string().min(1).optional(),
    allEnvironments: z.boolean().optional(),
  })
  .strict();

const listScoresSchema = z
  .object({
    ...pageFields,
    traceId: idSchema.optional(),
    scorerId: z.string().min(1).optional(),
    entityName: z.string().min(1).optional(),
    after: dateInput.optional(),
    before: dateInput.optional(),
    allEnvironments: z.boolean().optional(),
  })
  .strict();

export interface ListPlatformScoresInput {
  /** Zero-based page. */
  page?: number;
  /** 1–100, default 50. */
  perPage?: number;
  traceId?: string;
  scorerId?: string;
  /** The scored agent's or workflow's name, as its spans carry it. */
  entityName?: string;
  after?: Date | string;
  before?: Date | string;
  /** Include every environment even when the handle was opened for one. */
  allEnvironments?: boolean;
  signal?: AbortSignal;
}

export interface ListPlatformTracesInput {
  /** Zero-based page. */
  page?: number;
  /** 1–100, default 25. */
  perPage?: number;
  status?: PlatformTraceStatus;
  startedAfter?: Date | string;
  startedBefore?: Date | string;
  /** A managed agent's ID. */
  agentId?: string;
  runId?: string;
  threadId?: string;
  resourceId?: string;
  traceId?: string;
  /**
   * Ignore the environment this handle was opened with. Use it to follow a managed-agent run, whose
   * spans carry no environment.
   */
  allEnvironments?: boolean;
  signal?: AbortSignal;
}

export interface ListPlatformLogsInput {
  page?: number;
  perPage?: number;
  level?: PlatformLogLevel;
  after?: Date | string;
  before?: Date | string;
  traceId?: string;
  runId?: string;
  threadId?: string;
  allEnvironments?: boolean;
  signal?: AbortSignal;
}

function parse<T>(schema: z.ZodType<T>, value: unknown): T {
  const result = schema.safeParse(value);
  if (!result.success) {
    const issue = result.error.issues[0];
    throw new TypeError(
      `Invalid observability query: ${issue?.path.join('.') || 'input'} ${issue?.message ?? ''}`.trim(),
    );
  }
  return result.data;
}

function dateRange(after: Date | string | undefined, before: Date | string | undefined) {
  const date = (value: Date | string) => {
    const parsed = value instanceof Date ? value : new Date(value);
    if (Number.isNaN(parsed.getTime())) throw new TypeError(`Invalid observability query date: ${String(value)}`);
    return parsed;
  };
  if (after === undefined && before === undefined) return undefined;
  return {
    ...(after !== undefined ? { start: date(after) } : {}),
    ...(before !== undefined ? { end: date(before) } : {}),
  };
}

type Row = Record<string, unknown>;

const text = (value: unknown): string | null => (typeof value === 'string' && value ? value : null);

function timestamp(value: unknown): string | null {
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value.toISOString();
  if (typeof value !== 'string' || !value) return null;
  const time = Date.parse(value);
  return Number.isFinite(time) ? new Date(time).toISOString() : null;
}

function spanSummary(row: Row): PlatformSpanSummary {
  const startedAt = timestamp(row.startedAt);
  const endedAt = timestamp(row.endedAt);
  const error = row.error ?? null;
  const status: PlatformTraceStatus =
    row.status === 'success' || row.status === 'error' || row.status === 'running'
      ? row.status
      : error != null
        ? 'error'
        : endedAt === null
          ? 'running'
          : 'success';
  return {
    traceId: String(row.traceId ?? ''),
    spanId: String(row.spanId ?? ''),
    parentSpanId: text(row.parentSpanId),
    name: typeof row.name === 'string' ? row.name : '',
    spanType: typeof row.spanType === 'string' ? row.spanType : '',
    isEvent: row.isEvent === true,
    startedAt,
    endedAt,
    durationMs: startedAt && endedAt ? Math.max(0, Date.parse(endedAt) - Date.parse(startedAt)) : null,
    status,
    error,
    entityType: text(row.entityType),
    entityId: text(row.entityId),
    entityName: text(row.entityName),
  };
}

const context = (row: Row) => ({
  threadId: text(row.threadId),
  resourceId: text(row.resourceId),
  runId: text(row.runId),
  environment: text(row.environment),
});

function rows(body: unknown, key: string): Row[] {
  const list = body && typeof body === 'object' ? (body as Row)[key] : undefined;
  return Array.isArray(list) ? list.filter((item): item is Row => !!item && typeof item === 'object') : [];
}

function page<T>(
  body: unknown,
  items: T[],
  requested: { page: number; perPage: number },
): PlatformObservabilityPage<T> {
  const pagination = body && typeof body === 'object' ? ((body as Row).pagination as Row | undefined) : undefined;
  const total = typeof pagination?.total === 'number' ? pagination.total : null;
  return {
    items,
    page: typeof pagination?.page === 'number' ? pagination.page : requested.page,
    perPage: typeof pagination?.perPage === 'number' ? pagination.perPage : requested.perPage,
    total,
    hasMore: pagination?.hasMore === true,
  };
}

// ---------------------------------------------------------------------------
// Facade
// ---------------------------------------------------------------------------

interface ObservabilityHandleOptions extends ObservabilityContext {
  endpoint: string;
  region: ObservabilityRegion;
  environment: { id: string; name: string } | undefined;
}

/**
 * A project's traces, spans and logs, read from the query service in the project's observability
 * region. Every request carries the project scope. Get one from `project.getObservability()`.
 */
export class PlatformObservability {
  /** The observability region the project's spans are stored in. */
  readonly region: ObservabilityRegion;
  /** The query service base URL for that region. */
  readonly endpoint: string;
  readonly projectId: string;
  /** The environment results are limited to, or undefined for the whole project. */
  readonly environment: { id: string; name: string } | undefined;
  readonly #options: ObservabilityHandleOptions;

  /** @internal Use `project.getObservability()`. */
  constructor(options: ObservabilityHandleOptions) {
    this.#options = options;
    this.region = options.region;
    this.endpoint = options.endpoint;
    this.projectId = options.projectId;
    this.environment = options.environment;
  }

  #client(signal: AbortSignal | undefined): MastraClient {
    const { accessToken, projectId, organizationId, fetch: configuredFetch } = this.#options;
    const send = configuredFetch ?? fetch;
    return new MastraClient({
      baseUrl: this.endpoint,
      apiPrefix: '/api',
      // Retrying would repeat a refused redirect or a denied read; callers refresh instead.
      retries: 0,
      abortSignal: signal,
      credentials: 'omit',
      headers: {
        authorization: `Bearer ${accessToken}`,
        // Without the project header the service reads the whole organization.
        'X-Mastra-Project-Id': projectId,
        ...(organizationId ? { 'X-Mastra-Organization-Id': organizationId } : {}),
      },
      // Never follow a redirect: it would carry the credential to wherever it points.
      fetch: async (input, init) => {
        const response = await send(input, { ...init, redirect: 'error' });
        if (
          response.redirected ||
          response.type === 'opaqueredirect' ||
          (response.status >= 300 && response.status < 400)
        ) {
          await response.body?.cancel().catch(() => {});
          throw new MastraPlatformError(
            'The observability endpoint answered with a redirect, which is not followed',
            response.status,
            undefined,
          );
        }
        return response;
      },
    });
  }

  async #call<T>(
    operation: string,
    signal: AbortSignal | undefined,
    run: (client: MastraClient) => Promise<T>,
  ): Promise<T> {
    try {
      return await run(this.#client(signal));
    } catch (error) {
      if (error instanceof MastraClientError) {
        throw new MastraPlatformError(
          `${operation} failed (${error.status}): ${error.message}`,
          error.status,
          error.body,
          {
            cause: error,
          },
        );
      }
      throw error;
    }
  }

  #environmentFilter(all: boolean | undefined) {
    return !all && this.environment ? { environment: this.environment.name } : {};
  }

  /** Lists traces, newest first. Results are limited to this handle's environment unless `allEnvironments`. */
  async listTraces(input: ListPlatformTracesInput = {}): Promise<PlatformObservabilityPage<PlatformTraceSummary>> {
    const { signal, ...query } = input;
    const options = parse(listTracesSchema, query);
    const requested = { page: options.page ?? 0, perPage: options.perPage ?? 25 };
    const started = dateRange(options.startedAfter, options.startedBefore);
    const filters = {
      ...this.#environmentFilter(options.allEnvironments),
      ...(options.status ? { status: options.status } : {}),
      ...(options.agentId ? { entityType: 'agent' as const, entityId: options.agentId } : {}),
      ...(options.runId ? { runId: options.runId } : {}),
      ...(options.threadId ? { threadId: options.threadId } : {}),
      ...(options.resourceId ? { resourceId: options.resourceId } : {}),
      ...(options.traceId ? { traceId: options.traceId } : {}),
      ...(started ? { startedAt: started } : {}),
    };
    const body = await this.#call('List traces', signal, client =>
      client.listTraces({
        filters,
        pagination: requested,
        orderBy: { field: 'startedAt', direction: 'DESC' },
      }),
    );
    const items = rows(body, 'spans').map(row => ({
      ...spanSummary(row),
      ...context(row),
      inputPreview: text(row.inputPreview),
      outputPreview: text(row.outputPreview),
      errorPreview: text(row.errorPreview),
    }));
    return page(body, items, requested);
  }

  /**
   * A trace's spans for its timeline, without payloads. Reads the trace by ID within the project,
   * whatever environment the handle was opened with.
   */
  async getTrace(traceId: string, { signal }: { signal?: AbortSignal } = {}): Promise<PlatformTraceTimeline> {
    parse(idSchema, traceId);
    const body = await this.#call('Get trace', signal, client => client.getTraceLight(traceId));
    return { traceId, spans: rows(body, 'spans').map(spanSummary) };
  }

  /** One span with its input, output, attributes and metadata. */
  async getSpan(
    traceId: string,
    spanId: string,
    { signal }: { signal?: AbortSignal } = {},
  ): Promise<PlatformSpanDetail> {
    parse(idSchema, traceId);
    parse(idSchema, spanId);
    const body = await this.#call('Get span', signal, client => client.getSpan(traceId, spanId));
    const row = (body && typeof body === 'object' ? (body as Row).span : undefined) as Row | undefined;
    if (!row || typeof row !== 'object') {
      throw new MastraPlatformError(`Span ${spanId} was not returned`, 404, body);
    }
    return {
      ...spanSummary(row),
      ...context(row),
      input: row.input ?? null,
      output: row.output ?? null,
      attributes: row.attributes ?? null,
      metadata: row.metadata ?? null,
    };
  }

  /** Lists logs, newest first, limited to this handle's environment unless `allEnvironments`. */
  async listLogs(input: ListPlatformLogsInput = {}): Promise<PlatformObservabilityPage<PlatformLogRecord>> {
    const { signal, ...query } = input;
    const options = parse(listLogsSchema, query);
    const requested = { page: options.page ?? 0, perPage: options.perPage ?? 50 };
    const range = dateRange(options.after, options.before);
    const filters = {
      ...this.#environmentFilter(options.allEnvironments),
      ...(options.level ? { level: options.level } : {}),
      ...(options.traceId ? { traceId: options.traceId } : {}),
      ...(options.runId ? { runId: options.runId } : {}),
      ...(options.threadId ? { threadId: options.threadId } : {}),
      ...(range ? { timestamp: range } : {}),
    };
    const body = await this.#call('List logs', signal, client =>
      client.listLogsVNext({
        filters,
        pagination: requested,
        orderBy: { field: 'timestamp', direction: 'DESC' },
      }),
    );
    const items = rows(body, 'logs').map(row => ({
      logId: text(row.logId),
      timestamp: timestamp(row.timestamp),
      level: typeof row.level === 'string' ? row.level : 'info',
      message: typeof row.message === 'string' ? row.message : '',
      data: row.data ?? null,
      traceId: text(row.traceId),
      spanId: text(row.spanId),
      entityName: text(row.entityName),
      environment: text(row.environment),
    }));
    return page(body, items, requested);
  }

  /** Lists scores, newest first, limited to this handle's environment unless `allEnvironments`. */
  async listScores(input: ListPlatformScoresInput = {}): Promise<PlatformObservabilityPage<PlatformScoreRecord>> {
    const { signal, ...query } = input;
    const options = parse(listScoresSchema, query);
    const requested = { page: options.page ?? 0, perPage: options.perPage ?? 50 };
    const range = dateRange(options.after, options.before);
    const filters = {
      ...this.#environmentFilter(options.allEnvironments),
      ...(options.traceId ? { traceId: options.traceId } : {}),
      ...(options.scorerId ? { scorerId: options.scorerId } : {}),
      ...(options.entityName ? { entityName: options.entityName } : {}),
      ...(range ? { timestamp: range } : {}),
    };
    const body = await this.#call('List scores', signal, client =>
      client.listScores({
        filters,
        pagination: requested,
        orderBy: { field: 'timestamp', direction: 'DESC' },
      }),
    );
    const items = rows(body, 'scores').map(row => ({
      scoreId: text(row.scoreId),
      timestamp: timestamp(row.timestamp),
      traceId: text(row.traceId),
      spanId: text(row.spanId),
      scorerId: typeof row.scorerId === 'string' ? row.scorerId : '',
      scorerName: text(row.scorerName),
      score: typeof row.score === 'number' && Number.isFinite(row.score) ? row.score : null,
      reason: text(row.reason),
      entityType: text(row.entityType),
      entityName: text(row.entityName),
      environment: text(row.environment),
    }));
    return page(body, items, requested);
  }
}
