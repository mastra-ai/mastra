import { MastraClientError } from '@mastra/client-js';
import type { MastraClient } from '@mastra/client-js';
import { MastraError } from '@mastra/core/error';
import type { PaginationInfo } from '@mastra/core/storage';
import { MastraPlatformError, errorMessage } from '../provisioning/index';

type QueryValue = string | number | string[] | { field?: string; direction?: string } | undefined;

/**
 * How dataset requests are retried. Only requests that are safe to repeat are retried on network
 * failures and 5xx; a 429 means the request wasn't processed, so it's always retried.
 *
 * @internal Tests pass short delays; there's no public option.
 */
export interface RetryPolicy {
  /** Attempts for a request without a retry budget, including the first. */
  maxAttempts: number;
  firstDelayMs: number;
  maxDelayMs: number;
  /** Longest wait between attempts of a request with a retry budget. */
  budgetMaxDelayMs: number;
  /** Retry budget for `submitExperimentResult`, whose loss would waste a paid run. */
  submitBudgetMs: number;
  sleep: (ms: number) => Promise<void>;
  now: () => number;
}

export const DEFAULT_RETRY_POLICY: RetryPolicy = {
  maxAttempts: 4,
  firstDelayMs: 250,
  maxDelayMs: 4_000,
  budgetMaxDelayMs: 8_000,
  submitBudgetMs: 60_000,
  sleep: ms => new Promise(resolve => setTimeout(resolve, ms)),
  now: () => Date.now(),
};

export interface SendOptions {
  /** The request can be repeated without changing the result, so failures it may have reached the server with are retried. */
  idempotent?: boolean;
  /** Keep retrying until this many ms have passed, instead of stopping after `maxAttempts`. */
  retryBudgetMs?: number;
}

const RETRYABLE_STATUSES = new Set([500, 502, 503, 504]);
export const SCORES_NOT_STORED_DETAIL = 'Scores could not be stored';

/**
 * The Platform's dataset routes, which run core's own dataset handlers. Calls go through
 * `MastraClient.request` with core's argument shapes, which the generated client-js methods type
 * more narrowly; the server validates every body and query. Error responses throw
 * `MastraPlatformError`, as the rest of this package does.
 *
 * Retries happen here rather than in `MastraClient`, which is told not to retry, so the two don't
 * multiply and writes the server de-duplicates can be retried too.
 */
export class DatasetsHttp {
  readonly #client: MastraClient;
  readonly retryPolicy: RetryPolicy;

  constructor(client: MastraClient, retryPolicy: RetryPolicy = DEFAULT_RETRY_POLICY) {
    this.#client = client;
    this.retryPolicy = retryPolicy;
  }

  get<T>(path: string, query?: Record<string, QueryValue>): Promise<T> {
    const url = `${path}${toQueryString(query)}`;
    return this.#withRetries('GET', path, () => this.#client.request<T>(url, { retries: 0 }), { idempotent: true });
  }

  send<T>(method: 'POST' | 'PATCH' | 'DELETE', path: string, body?: object, options: SendOptions = {}): Promise<T> {
    return this.#withRetries(
      method,
      path,
      () => this.#client.request<T>(path, { method, retries: 0, ...(body ? { body } : {}) }),
      options,
    );
  }

  async #withRetries<T>(method: string, path: string, request: () => Promise<T>, options: SendOptions): Promise<T> {
    const policy = this.retryPolicy;
    const budget = options.retryBudgetMs;
    const deadline = budget === undefined ? undefined : policy.now() + budget;
    const maxDelay = budget === undefined ? policy.maxDelayMs : policy.budgetMaxDelayMs;
    for (let attempt = 1; ; attempt++) {
      try {
        return await platformErrors(method, path, request());
      } catch (error) {
        if (!retryable(error, options.idempotent ?? false)) throw error;
        // Full jitter, so many clients recovering from the same outage don't retry in step.
        const delay = Math.random() * Math.min(maxDelay, policy.firstDelayMs * 2 ** (attempt - 1));
        const outOfTries = deadline === undefined ? attempt >= policy.maxAttempts : policy.now() + delay >= deadline;
        if (outOfTries) throw error;
        await policy.sleep(delay);
      }
    }
  }
}

function retryable(error: unknown, idempotent: boolean): boolean {
  if (error instanceof MastraPlatformError) {
    if (error.status === 429) return true;
    // The result was saved and its scores may have been; the caller reads it back instead.
    if ((error.body as { detail?: unknown } | undefined)?.detail === SCORES_NOT_STORED_DETAIL) return false;
    return idempotent && error.status !== undefined && RETRYABLE_STATUSES.has(error.status);
  }
  // `fetch` rejects with a TypeError when the connection fails or drops; the request may have arrived.
  return idempotent && error instanceof TypeError;
}

async function platformErrors<T>(method: string, path: string, request: Promise<T>): Promise<T> {
  try {
    return await request;
  } catch (error) {
    if (!(error instanceof MastraClientError)) throw error;
    const reason = errorMessage(error.body) ?? error.statusText;
    throw new MastraPlatformError(`${method} ${path} failed (${error.status}): ${reason}`, error.status, error.body);
  }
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
