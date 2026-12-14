import { createRequire } from 'node:module';
import { decodeFetchFailure, decodeResponse, PlatformDatasetsStorageError } from './errors';
import type { Failure } from './errors';
import { operationKind, voidOperations } from './operations';
import type { Operation, StorageDomainName } from './operations';
import { encodeArgs, reviveResult } from './wire';

/** @internal How the client retries. Tests inject `sleep`, `now` and `random`. */
export interface RetryPolicy {
  /** Retries stop when the next wait would end past this many ms after the call started. */
  budgetMs: number;
  /** Per request; above the Platform's 30 s upstream timeout, so its answer arrives first. */
  attemptTimeoutMs: number;
  /** Backoff without `Retry-After`: full jitter, doubling from `firstDelayMs` up to `maxDelayMs`. */
  firstDelayMs: number;
  maxDelayMs: number;
  sleep: (ms: number) => Promise<void>;
  now: () => number;
  random: () => number;
}

export const DEFAULT_RETRY_POLICY: RetryPolicy = {
  budgetMs: 30_000,
  attemptTimeoutMs: 40_000,
  firstDelayMs: 250,
  maxDelayMs: 4_000,
  sleep: ms => new Promise(resolve => setTimeout(resolve, ms)),
  now: () => Date.now(),
  random: () => Math.random(),
};

export interface TransportOptions {
  apiUrl: string;
  projectId: string;
  accessToken: string;
  organizationId?: string;
  fetch?: typeof fetch;
  retry?: Partial<RetryPolicy>;
}

function coreVersion(): string {
  try {
    return (createRequire(import.meta.url)('@mastra/core/package.json') as { version: string }).version;
  } catch {
    return 'unknown';
  }
}

export class Transport {
  readonly #endpoint: string;
  readonly #headers: Record<string, string>;
  readonly #fetch: typeof fetch;
  readonly #policy: RetryPolicy;

  constructor(options: TransportOptions) {
    const apiUrl = options.apiUrl.replace(/\/+$/, '');
    this.#endpoint = `${apiUrl}/v1/server/projects/${encodeURIComponent(options.projectId)}/datasets-storage/operations`;
    this.#headers = {
      authorization: `Bearer ${options.accessToken}`,
      'content-type': 'application/json',
      'x-mastra-core-version': coreVersion(),
      ...(options.organizationId ? { 'x-organization-id': options.organizationId } : {}),
    };
    this.#fetch = options.fetch ?? globalThis.fetch;
    this.#policy = { ...DEFAULT_RETRY_POLICY, ...options.retry };
  }

  /** Runs one operation, retrying only when that can't duplicate a write. */
  async request(domain: StorageDomainName, op: Operation, args: unknown[]): Promise<unknown> {
    const operation = `${domain}.${op}`;
    const kind = operationKind(op, args);
    const body = encodeArgs(args);
    const policy = this.#policy;
    const started = policy.now();

    for (let attempts = 1; ; attempts++) {
      const outcome = await this.#attempt(operation, body, { operation, attempts, elapsedMs: policy.now() - started });
      if (!('retry' in outcome)) return voidOperations.has(op) ? undefined : reviveResult(op, outcome.result);

      const repeatable = outcome.retry === 'safe' || (outcome.retry === 'unknown' && kind !== 'write');
      if (!repeatable) throw outcome.error;
      const delay =
        outcome.retryAfterMs ??
        policy.random() * Math.min(policy.maxDelayMs, policy.firstDelayMs * 2 ** (attempts - 1));
      if (policy.now() + delay - started > policy.budgetMs) throw outcome.error;
      await policy.sleep(delay);
    }
  }

  async #attempt(
    operation: string,
    body: string,
    context: { operation: string; attempts: number; elapsedMs: number },
  ): Promise<{ result: unknown } | Failure> {
    const timeoutMs = this.#policy.attemptTimeoutMs;
    let response: Response;
    let text: string;
    try {
      response = await this.#fetch(`${this.#endpoint}/${operation}`, {
        method: 'POST',
        headers: this.#headers,
        body,
        signal: AbortSignal.timeout(timeoutMs),
      });
      text = await response.text();
    } catch (error) {
      return decodeFetchFailure(context, error, timeoutMs);
    }

    if (!response.ok) {
      return decodeResponse(
        context,
        {
          status: response.status,
          contentType: response.headers.get('content-type') ?? '',
          retryAfterMs: retryAfter(response.headers.get('retry-after'), this.#policy.now()),
        },
        text,
      );
    }
    try {
      return { result: (JSON.parse(text) as { result?: unknown }).result ?? null };
    } catch (error) {
      return {
        retry: 'never',
        error: new PlatformDatasetsStorageError({
          ...context,
          id: 'DATASETS_STORAGE_HTTP_ERROR',
          category: 'THIRD_PARTY',
          status: response.status,
          retrySafe: false,
          text: `The Mastra Platform answered \`${operation}\` with a body that isn't JSON.`,
          cause: error,
        }),
      };
    }
  }
}

function retryAfter(header: string | null, now: number): number | undefined {
  if (!header) return undefined;
  const seconds = Number(header);
  if (Number.isFinite(seconds)) return Math.max(0, seconds * 1000);
  const date = Date.parse(header);
  return Number.isNaN(date) ? undefined : Math.max(0, date - now);
}
