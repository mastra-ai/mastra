import { MastraError } from '@mastra/core/error';
import type { ErrorCategory, ErrorDomain } from '@mastra/core/error';
import { DatasetItemIdentityConflictError } from '@mastra/core/storage';
import type { DatasetItem, DatasetItemIdentityConflictDetail } from '@mastra/core/storage';
import { isRecord } from './wire';

type Category = `${ErrorCategory}`;

export interface PlatformDatasetsStorageErrorInit {
  id: Uppercase<string>;
  text: string;
  category: Category;
  /** The forwarded operation, e.g. `'datasets.addItem'`. */
  operation: string;
  status?: number;
  retrySafe: boolean;
  retryAfterMs?: number;
  attempts: number;
  cause?: unknown;
}

/**
 * A failure of the Platform behind `project.datasets.storage`: the project's database isn't set up,
 * the Platform couldn't be reached, the token can't do this, and so on.
 *
 * Errors that a local store would throw (not found, conflicts, schema validation) come through as
 * that same error instead.
 */
export class PlatformDatasetsStorageError extends MastraError {
  /** The forwarded operation, e.g. `'datasets.addItem'`. */
  readonly operation: string;
  /** The HTTP status; `undefined` for network errors and timeouts. */
  readonly status: number | undefined;
  /**
   * `true` only when the Platform certainly didn't run the call, so repeating it can't duplicate a
   * write. When `false`, a write may have been applied: check before repeating it.
   */
  readonly retrySafe: boolean;
  /** From the `Retry-After` header, when the Platform sent one. */
  readonly retryAfterMs: number | undefined;
  /** How many requests were made, retries included. */
  readonly attempts: number;

  constructor(init: PlatformDatasetsStorageErrorInit) {
    super(
      {
        id: init.id,
        text: init.text,
        domain: 'STORAGE',
        category: init.category,
        details: {
          operation: init.operation,
          retrySafe: init.retrySafe,
          attempts: init.attempts,
          ...(init.status !== undefined && { status: init.status }),
        },
      },
      init.cause,
    );
    this.name = 'PlatformDatasetsStorageError';
    this.operation = init.operation;
    this.status = init.status;
    this.retrySafe = init.retrySafe;
    this.retryAfterMs = init.retryAfterMs;
    this.attempts = init.attempts;
  }
}

export interface PlatformDatasetsStorageBatchErrorInit {
  total: number;
  savedItems: DatasetItem[];
  savedVersions: number[];
  previousVersion: number | undefined;
  failedChunk: { start: number; end: number };
  failedChunkOutcome: 'not_saved' | 'unknown';
  cause: Error;
}

/**
 * A `batchInsertItems` call that was sent in several chunks failed after the first chunk, or with an
 * unknown outcome. Each chunk is atomic: it was saved entirely, at one new dataset version, or not at all.
 */
export class PlatformDatasetsStorageBatchError extends PlatformDatasetsStorageError {
  /** Items from the chunks before the failed one, in input order. These are stored. */
  readonly savedItems: DatasetItem[];
  /** The dataset versions those chunks created, ascending. */
  readonly savedVersions: number[];
  /** The dataset version before the call. */
  readonly previousVersion: number | undefined;
  /** Input indexes of the failed chunk; `end` is exclusive. */
  readonly failedChunk: { start: number; end: number };
  /**
   * `'not_saved'`: the failed chunk certainly wasn't stored. `'unknown'`: no answer came back, so the
   * chunk was either stored entirely or not at all.
   */
  readonly failedChunkOutcome: 'not_saved' | 'unknown';
  /** Items from this input index on were never sent. */
  readonly notSentFrom: number;

  constructor(init: PlatformDatasetsStorageBatchErrorInit) {
    const typed = init.cause instanceof PlatformDatasetsStorageError ? init.cause : undefined;
    super({
      id: 'DATASETS_STORAGE_BATCH_PARTIAL',
      text: batchMessage(init),
      category: 'THIRD_PARTY',
      operation: 'datasets.batchInsertItems',
      status: typed?.status ?? (init.cause as { status?: number }).status,
      retrySafe: init.failedChunkOutcome === 'not_saved',
      retryAfterMs: typed?.retryAfterMs,
      attempts: typed?.attempts ?? 1,
      cause: init.cause,
    });
    this.savedItems = init.savedItems;
    this.savedVersions = init.savedVersions;
    this.previousVersion = init.previousVersion;
    this.failedChunk = init.failedChunk;
    this.failedChunkOutcome = init.failedChunkOutcome;
    this.notSentFrom = init.failedChunk.end;
  }
}

const count = (n: number) => n.toLocaleString('en-US');
const range = (start: number, end: number) =>
  end - start === 1 ? `Item ${count(start)}` : `Items ${count(start)}–${count(end - 1)}`;

function batchMessage({
  total,
  savedItems,
  savedVersions,
  failedChunk,
  failedChunkOutcome,
  cause,
}: PlatformDatasetsStorageBatchErrorInit) {
  const versions = savedVersions.length
    ? ` (dataset version${savedVersions.length > 1 ? 's' : ''} ${savedVersions.join(', ')})`
    : '';
  const failed =
    failedChunkOutcome === 'unknown'
      ? `${range(failedChunk.start, failedChunk.end)}: no answer from the Platform (${cause.message}), they may or may not have been saved.`
      : `${range(failedChunk.start, failedChunk.end)} weren't saved: ${cause.message}`;
  const notSent = failedChunk.end < total ? ` ${range(failedChunk.end, total)} weren't sent.` : '';
  const next =
    failedChunkOutcome === 'unknown'
      ? 'To continue without duplicates, re-import with `externalId` set, or check the dataset version before resuming.'
      : `To continue, resume from item ${count(failedChunk.start)}, or re-import with \`externalId\` set.`;
  return `Saved ${count(savedItems.length)} of ${count(total)} items${versions}. ${failed}${notSent} ${next}`;
}

/**
 * Whether a failed request may be repeated:
 * - `safe`: the Platform certainly didn't run it.
 * - `unknown`: it may have run; only reads and idempotent writes are repeated.
 * - `never`: repeating it gives the same answer.
 */
export type Retry = 'safe' | 'unknown' | 'never';

export interface Failure {
  error: Error;
  retry: Retry;
  retryAfterMs?: number;
}

interface Context {
  operation: string;
  attempts: number;
  elapsedMs: number;
}

const HTTP_ERROR = 'DATASETS_STORAGE_HTTP_ERROR';

/** Maps a non-2xx response to the error a local store would throw, or a typed transport error. */
export function decodeResponse(
  context: Context,
  response: { status: number; contentType: string; retryAfterMs?: number },
  text: string,
): Failure {
  const { status, retryAfterMs } = response;
  const body = parseBody(text);
  const detail = typeof body?.detail === 'string' ? body.detail : undefined;
  const typed = (init: Omit<PlatformDatasetsStorageErrorInit, 'operation' | 'attempts' | 'status' | 'retryAfterMs'>) =>
    new PlatformDatasetsStorageError({ ...init, ...context, status, retryAfterMs });
  const op = `\`${context.operation}\``;

  switch (body?.id) {
    case 'PROJECT_DATABASE_NOT_SET_UP':
      return {
        retry: 'never',
        error: typed({
          id: body.id,
          category: 'USER',
          retrySafe: true,
          text: `The Mastra Platform project has no database yet, so ${op} can't run. Run \`project.setupAgents()\` or set up agents for the project in Studio, then retry.`,
        }),
      };
    case 'PROJECT_DATABASE_FAILED':
      return {
        retry: 'never',
        error: typed({
          id: body.id,
          category: 'USER',
          retrySafe: true,
          text: `The Mastra Platform project's database could not be set up, so ${op} can't run. Retry the setup in Studio.`,
        }),
      };
    case 'PROJECT_DATABASE_PROVISIONING':
      return {
        retry: 'safe',
        retryAfterMs,
        error: typed({
          id: body.id,
          category: 'SYSTEM',
          retrySafe: true,
          text: `The Mastra Platform project's database is still being set up after ${Math.round(context.elapsedMs / 1000)} s. Retry ${op} shortly.`,
        }),
      };
    case 'STORAGE_UNAVAILABLE': {
      const retrySafe = body.retrySafe === true;
      return {
        retry: retrySafe ? 'safe' : 'unknown',
        retryAfterMs,
        error: typed({
          id: body.id,
          category: 'THIRD_PARTY',
          retrySafe,
          text: `${op}: ${detail ?? 'The project database is unreachable.'}`,
        }),
      };
    }
    case 'DATASETS_STORAGE_INTERNAL':
      return {
        retry: 'never',
        error: typed({
          id: body.id,
          category: 'SYSTEM',
          retrySafe: false,
          text: `The Mastra Platform failed to run ${op}.`,
        }),
      };
    case 'DATASETS_STORAGE_OPERATION_UNSUPPORTED':
      return {
        retry: 'never',
        error: typed({
          id: body.id,
          category: 'SYSTEM',
          retrySafe: true,
          text: `This Mastra Platform doesn't support ${op} yet. Use a @mastra/core version the Platform supports, or retry after the Platform is updated.`,
        }),
      };
  }

  const passthrough = body && !isProblem(response.contentType, body) ? storeError(body, detail) : undefined;
  if (passthrough) return { retry: 'never', error: passthrough };

  const reason = detail ?? (typeof body?.title === 'string' ? body.title : undefined) ?? snippet(text);
  if (status === 401 || status === 403) {
    const permission = context.operation.split('.')[0] === 'experiments' ? 'experiments:write' : 'datasets:write';
    return {
      retry: 'never',
      error: typed({
        id: status === 401 ? 'DATASETS_STORAGE_UNAUTHORIZED' : 'DATASETS_STORAGE_FORBIDDEN',
        category: 'USER',
        retrySafe: true,
        text:
          status === 401
            ? `The Mastra Platform rejected the access token for ${op}: ${reason}`
            : `The access token can't run ${op}: ${reason}. Writes need the \`${permission}\` permission.`,
      }),
    };
  }
  if (status === 404) {
    return {
      retry: 'never',
      error: typed({
        id: 'DATASETS_STORAGE_NOT_AVAILABLE',
        category: 'USER',
        retrySafe: true,
        text: `Mastra Platform datasets storage isn't available for this project: ${reason}. Datasets must be enabled for the organization.`,
      }),
    };
  }
  const retry: Retry = status === 429 ? 'safe' : status >= 500 ? 'unknown' : 'never';
  return {
    retry,
    retryAfterMs,
    error: typed({
      id: HTTP_ERROR,
      category: 'THIRD_PARTY',
      retrySafe: status === 429,
      text: `Mastra Platform request for ${op} failed (${status}): ${reason}`,
    }),
  };
}

const NOT_SENT_CODES = new Set(['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN']);

/** Maps a fetch that got no response: a timeout, or a connection that failed or dropped. */
export function decodeFetchFailure(context: Context, cause: unknown, timeoutMs: number): Failure {
  if (cause instanceof Error && (cause.name === 'TimeoutError' || cause.name === 'AbortError')) {
    return {
      retry: 'unknown',
      error: new PlatformDatasetsStorageError({
        ...context,
        id: 'DATASETS_STORAGE_TIMEOUT',
        category: 'THIRD_PARTY',
        retrySafe: false,
        text: `No answer from the Mastra Platform for \`${context.operation}\` in ${Math.round(timeoutMs / 1000)} s; a write may have been applied.`,
        cause,
      }),
    };
  }
  const code = errorCode(cause);
  const notSent = code !== undefined && NOT_SENT_CODES.has(code);
  return {
    retry: notSent ? 'safe' : 'unknown',
    error: new PlatformDatasetsStorageError({
      ...context,
      id: 'DATASETS_STORAGE_NETWORK',
      category: 'THIRD_PARTY',
      retrySafe: notSent,
      text: `Couldn't reach the Mastra Platform for \`${context.operation}\`${code ? ` (${code})` : ''}${notSent ? '' : '; a write may have been applied'}.`,
      cause,
    }),
  };
}

/** The error a local store would have thrown, rebuilt from the Platform's body. */
function storeError(body: Record<string, unknown>, detail: string | undefined): Error | undefined {
  if (detail === undefined) return undefined;
  if (body.name === 'MastraError' && typeof body.id === 'string') {
    if (body.id === 'DATASET_ITEM_IDENTITY_CONFLICT' && Array.isArray(body.conflicts)) {
      return new DatasetItemIdentityConflictError(body.conflicts as DatasetItemIdentityConflictDetail[]);
    }
    return new MastraError({
      id: body.id as Uppercase<string>,
      text: detail,
      domain: (body.domain as `${ErrorDomain}`) ?? 'STORAGE',
      category: (body.category as Category) ?? 'USER',
      details: isRecord(body.details) ? (body.details as MastraError['details']) : {},
    });
  }
  // Core's schema errors and plain not-found errors: same name, message and fields.
  if (body.name === 'SchemaValidationError' || body.name === 'SchemaUpdateValidationError' || body.name === 'Error') {
    const { name, detail: _detail, ...fields } = body;
    const error = Object.assign(new Error(detail), fields);
    error.name = name as string;
    return error;
  }
  return undefined;
}

function isProblem(contentType: string, body: Record<string, unknown>) {
  return contentType.includes('problem+json') || (typeof body.title === 'string' && typeof body.status === 'number');
}

function parseBody(text: string): Record<string, unknown> | undefined {
  try {
    const parsed: unknown = JSON.parse(text);
    return isRecord(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

function snippet(text: string) {
  const trimmed = text.replace(/\s+/g, ' ').trim();
  if (!trimmed) return 'no response body';
  return trimmed.length > 200 ? `${trimmed.slice(0, 200)}…` : trimmed;
}

function errorCode(error: unknown, depth = 0): string | undefined {
  if (!error || typeof error !== 'object' || depth > 5) return undefined;
  const { code, cause, errors } = error as { code?: unknown; cause?: unknown; errors?: unknown };
  if (typeof code === 'string' && /^E[A-Z_]+$/.test(code)) return code;
  if (Array.isArray(errors)) {
    for (const inner of errors) {
      const found = errorCode(inner, depth + 1);
      if (found) return found;
    }
  }
  return errorCode(cause, depth + 1);
}
