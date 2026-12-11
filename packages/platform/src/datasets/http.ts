import { MastraClientError } from '@mastra/client-js';
import type { MastraClient } from '@mastra/client-js';
import { MastraError } from '@mastra/core/error';
import type { PaginationInfo } from '@mastra/core/storage';
import { MastraPlatformError, errorMessage } from '../provisioning/index';

type QueryValue = string | number | string[] | { field?: string; direction?: string } | undefined;

const MAX_ATTEMPTS = 4;
const FIRST_DELAY_MS = 250;
const MAX_DELAY_MS = 4_000;
const RETRYABLE_STATUSES = new Set([429, 500, 502, 503, 504]);

// The Platform answers 502 with this `detail` when it saved a result but couldn't confirm its
// scores were stored: a definitive answer, not an outage. Matched by text until the Platform gives
// this case a stable error code.
export const SCORES_NOT_STORED_DETAIL = 'Scores could not be stored';

/**
 * The Platform's dataset routes, which run core's own dataset handlers. Calls go through
 * `MastraClient.request` with core's argument shapes, which the generated client-js methods type
 * more narrowly; the server validates every body and query. Error responses throw
 * `MastraPlatformError`, as the rest of this package does.
 *
 * Rate limits (429), 5xx and network errors are retried with backoff. A write is retried after a
 * 5xx or network error only when the caller marks it `idempotent`, since the Platform may have
 * applied it before failing; a 429 is refused before anything is applied, so every call retries it.
 */
export class DatasetsHttp {
  readonly #client: MastraClient;

  constructor(client: MastraClient) {
    this.#client = client;
  }

  get<T>(path: string, query?: Record<string, QueryValue>): Promise<T> {
    return this.#request('GET', path, `${path}${toQueryString(query)}`, {}, true);
  }

  send<T>(
    method: 'POST' | 'PATCH' | 'DELETE',
    path: string,
    body?: object,
    options: { idempotent?: boolean } = {},
  ): Promise<T> {
    return this.#request(method, path, path, { method, ...(body ? { body } : {}) }, options.idempotent ?? false);
  }

  async #request<T>(
    method: string,
    path: string,
    url: string,
    init: { method?: string; body?: object },
    idempotent: boolean,
  ): Promise<T> {
    for (let attempt = 1; ; attempt++) {
      try {
        // This loop owns retries, so the client sends each attempt once.
        return await this.#client.request<T>(url, { ...init, retries: 0 });
      } catch (error) {
        if (attempt >= MAX_ATTEMPTS || !retryable(error, idempotent)) throw toPlatformError(method, path, error);
        await sleep(backoff(attempt));
      }
    }
  }
}

function retryable(error: unknown, idempotent: boolean): boolean {
  if (error instanceof MastraClientError) {
    if (error.status === 429) return true;
    if (!idempotent || !RETRYABLE_STATUSES.has(error.status)) return false;
    return (error.body as { detail?: unknown } | undefined)?.detail !== SCORES_NOT_STORED_DETAIL;
  }
  // `fetch` rejects with a TypeError when the connection fails.
  return idempotent && error instanceof TypeError;
}

function backoff(attempt: number): number {
  const delay = Math.min(FIRST_DELAY_MS * 2 ** (attempt - 1), MAX_DELAY_MS);
  return delay / 2 + Math.random() * (delay / 2);
}

function sleep(ms: number) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function toPlatformError(method: string, path: string, error: unknown): unknown {
  if (!(error instanceof MastraClientError)) return error;
  const reason = errorMessage(error.body) ?? error.statusText;
  return new MastraPlatformError(`${method} ${path} failed (${error.status}): ${reason}`, error.status, error.body);
}

function toQueryString(query: Record<string, QueryValue> | undefined): string {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(query ?? {})) {
    if (value === undefined) continue;
    if (Array.isArray(value)) {
      for (const entry of value) params.append(key, entry);
    } else if (typeof value === 'object') {
      if (value.field) params.set(`${key}[field]`, value.field);
      if (value.direction) params.set(`${key}[direction]`, value.direction);
    } else {
      params.set(key, String(value));
    }
  }
  const qs = params.toString();
  return qs ? `?${qs}` : '';
}

export const datasetPath = (datasetId: string, ...rest: (string | number)[]) =>
  `/datasets/${[datasetId, ...rest].map(part => encodeURIComponent(part)).join('/')}`;

// Response fields the server sends as ISO strings and core's types declare as `Date`.
export const DATASET_DATES = ['createdAt', 'updatedAt'] as const;
export const VERSION_DATES = ['createdAt'] as const;
export const EXPERIMENT_DATES = ['startedAt', 'completedAt', 'createdAt', 'updatedAt'] as const;
export const RESULT_DATES = ['startedAt', 'completedAt', 'createdAt'] as const;

/**
 * Turn a JSON response into core's type by parsing the named date fields. Only those top-level
 * fields are touched, so dates inside item `input`/`metadata` stay as the caller stored them. The
 * Platform serves core's own handlers, so their response schemas are the shapes being converted.
 */
export function revive<T>(value: object, dateKeys: readonly string[]): T {
  const out: Record<string, unknown> = { ...value };
  for (const key of dateKeys) {
    const raw = out[key];
    if (typeof raw === 'string') out[key] = new Date(raw);
  }
  return out as T;
}

export function isNotFound(error: unknown): boolean {
  return error instanceof MastraPlatformError && error.status === 404;
}

export function notFound(id: 'DATASET_NOT_FOUND' | 'EXPERIMENT_NOT_FOUND', text: string, cause: unknown): MastraError {
  return new MastraError({ id, text, domain: 'STORAGE', category: 'USER' }, cause);
}

/**
 * Throws for core options the Platform's API can't honor, instead of silently dropping them. The
 * error is the `400` the Platform would answer with; `body.code` names the refusal.
 */
export function rejectUnsupported(method: string, args: object | undefined, keys: readonly string[]): void {
  if (!args) return;
  const given = keys.filter(key => (args as Record<string, unknown>)[key] !== undefined);
  if (given.length === 0) return;
  throw refusal(
    `${method}: ${given.join(', ')} ${given.length === 1 ? 'is' : 'are'} not supported by Mastra Platform datasets`,
    { code: 'PLATFORM_DATASETS_UNSUPPORTED_OPTION', method, options: given },
  );
}

export function unsupportedMethod(method: string, hint: string): MastraPlatformError {
  return refusal(`${method} is not supported by Mastra Platform datasets. ${hint}`, {
    code: 'PLATFORM_DATASETS_UNSUPPORTED_METHOD',
    method,
  });
}

export function refusal(message: string, body: { code: string; method: string; options?: string[] }) {
  return new MastraPlatformError(message, 400, body);
}

const PAGE_SIZE = 100;

/** Reads every page of a paginated route; HTTP pagination has no `perPage: false`. */
export async function readAllPages<T>(
  fetchPage: (page: number, perPage: number) => Promise<{ rows: T[]; pagination: PaginationInfo }>,
): Promise<T[]> {
  const rows: T[] = [];
  for (let page = 0; ; page++) {
    const result = await fetchPage(page, PAGE_SIZE);
    rows.push(...result.rows);
    if (!result.pagination.hasMore || result.rows.length === 0) return rows;
  }
}

/** Applies core's `page`/`perPage` (including `perPage: false`) to rows filtered on this side. */
export function paginate<T>(
  rows: T[],
  page = 0,
  perPage: number | false = 20,
): { rows: T[]; pagination: PaginationInfo } {
  if (perPage === false) {
    return { rows, pagination: { total: rows.length, page: 0, perPage: false, hasMore: false } };
  }
  const start = page * perPage;
  return {
    rows: rows.slice(start, start + perPage),
    pagination: { total: rows.length, page, perPage, hasMore: start + perPage < rows.length },
  };
}
