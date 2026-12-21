import { SchemaUpdateValidationError, SchemaValidationError } from '@mastra/core/datasets';
import type { FieldError } from '@mastra/core/datasets';
import { MastraError } from '@mastra/core/error';
import type { ErrorCategory, ErrorDomain } from '@mastra/core/error';
import { DatasetItemIdentityConflictError } from '@mastra/core/storage';
import type { DatasetItemIdentityConflictDetail } from '@mastra/core/storage';
import type { OperationKind } from './operations';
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
 * A failure of the Platform behind `project.getDatasetsStorage()` and `project.getExperimentsStorage()`:
 * the project's database isn't set up, the Platform couldn't be reached, the token can't do this, and so on.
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
   * Whether repeating this exact call can't duplicate a write: always `true` for reads and for writes
   * that are safe to repeat, and for other writes only when the Platform certainly didn't run them.
   * When `false`, the write may have been applied.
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
  /** The chunked call; `'batchInsertItems'` when left out. */
  operation?: 'batchInsertItems' | 'batchDeleteItems';
  savedItems: number;
  totalItems: number;
  /** Every item sent had an `externalId`, so repeating the whole call can't duplicate items. */
  retrySafe: boolean;
  cause: Error;
}

/**
 * A `batchInsertItems` or `batchDeleteItems` call sent in several chunks failed after at least one chunk
 * went through. (When the first chunk fails, its own error is thrown instead.) `operation` says which.
 *
 * The first `savedItems` items are saved, or their deletes ran (an ID with no item is skipped, as in one
 * request). The rest may or may not be: the failed chunk may
 * still run after this error, and later chunks weren't sent. For an import, `retrySafe` is `true` only
 * when every item had an `externalId`; then re-running the whole import is safe, because saved items
 * resolve to their existing ids. A delete is never `retrySafe`, because a repeat can add a dataset
 * version; deleting the same items again skips the ones already deleted.
 */
export class PlatformDatasetsStorageBatchError extends PlatformDatasetsStorageError {
  /** How many items, from the start of the input, are saved. For `batchDeleteItems`, how many IDs were processed. */
  readonly savedItems: number;
  /** How many items the call was given. */
  readonly totalItems: number;

  constructor(init: PlatformDatasetsStorageBatchErrorInit) {
    const typed = init.cause instanceof PlatformDatasetsStorageError ? init.cause : undefined;
    const deleting = init.operation === 'batchDeleteItems';
    const next = deleting
      ? 'Delete the same items again to finish: items already deleted are skipped.'
      : init.retrySafe
        ? 'Every item has an `externalId`, so re-running the whole import is safe.'
        : 'Re-running this import is safe only if every item has an `externalId`.';
    super({
      id: 'DATASETS_STORAGE_BATCH_PARTIAL',
      text: `${deleting ? 'Processed the deletes of' : 'Saved'} the first ${count(init.savedItems)} of ${count(init.totalItems)} items. The rest may or may not be ${deleting ? 'deleted' : 'saved'}: ${init.cause.message} ${next}`,
      category: 'THIRD_PARTY',
      operation: `datasets.${init.operation ?? 'batchInsertItems'}`,
      status: typed?.status ?? (init.cause as { status?: number }).status,
      retrySafe: init.retrySafe,
      retryAfterMs: typed?.retryAfterMs,
      attempts: typed?.attempts ?? 1,
      cause: init.cause,
    });
    this.savedItems = init.savedItems;
    this.totalItems = init.totalItems;
  }
}

const count = (n: number) => n.toLocaleString('en-US');

/**
 * What a failed request says:
 * - `outcome`: `'not_run'` when the Platform certainly didn't run the call, `'unknown'` when it may have.
 * - `transient`: whether trying again can get a different answer.
 * The transport repeats a transient failure when the call didn't run, or when it's a read or a write
 * that's safe to repeat.
 */
export interface Failure {
  error: Error;
  outcome: 'not_run' | 'unknown';
  transient: boolean;
  retryAfterMs?: number;
}

interface Context {
  operation: string;
  kind: OperationKind;
  attempts: number;
  elapsedMs: number;
}

type TypedInit = Omit<PlatformDatasetsStorageErrorInit, 'operation' | 'attempts' | 'retrySafe'>;

/** A failure carrying a typed error whose `retrySafe` follows from the call's kind and the outcome. */
function failure(context: Context, outcome: Failure['outcome'], transient: boolean, init: TypedInit): Failure {
  const error = new PlatformDatasetsStorageError({
    ...init,
    operation: context.operation,
    attempts: context.attempts,
    retrySafe: context.kind !== 'write' || outcome === 'not_run',
  });
  return { error, outcome, transient, retryAfterMs: init.retryAfterMs };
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
  const op = `\`${context.operation}\``;
  const fail = (outcome: Failure['outcome'], transient: boolean, init: Omit<TypedInit, 'status' | 'retryAfterMs'>) =>
    failure(context, outcome, transient, { ...init, status, retryAfterMs });

  switch (body?.id) {
    case 'PROJECT_DATABASE_NOT_SET_UP':
      return fail('not_run', false, {
        id: body.id,
        category: 'USER',
        text: `The Mastra Platform project has no database yet, so ${op} can't run. Run \`project.setupAgents()\` or set up agents for the project in Studio, then retry.`,
      });
    case 'PROJECT_DATABASE_FAILED':
      return fail('not_run', false, {
        id: body.id,
        category: 'USER',
        text: `The Mastra Platform project's database could not be set up, so ${op} can't run. Retry the setup in Studio.`,
      });
    case 'PROJECT_DATABASE_PROVISIONING':
      return fail('not_run', true, {
        id: body.id,
        category: 'SYSTEM',
        text: `The Mastra Platform project's database is still being set up after ${Math.round(context.elapsedMs / 1000)} s. Retry ${op} shortly.`,
      });
    case 'STORAGE_UNAVAILABLE': {
      const notRun = body.retrySafe === true;
      return fail(notRun ? 'not_run' : 'unknown', true, {
        id: body.id,
        category: 'THIRD_PARTY',
        text: `${op}: ${detail ?? 'The project database is unreachable.'}${notRun ? '' : ' A write may have been applied.'}`,
      });
    }
    case 'DATASETS_STORAGE_INTERNAL':
      // The Platform's catch-all: it may come after a commit, and repeating it usually fails the same way.
      return fail('unknown', false, {
        id: body.id,
        category: 'SYSTEM',
        text: `The Mastra Platform failed to run ${op}. A write may have been applied.`,
      });
    case 'DATASETS_STORAGE_OPERATION_UNSUPPORTED':
      return fail('not_run', false, {
        id: body.id,
        category: 'SYSTEM',
        text: `This Mastra Platform doesn't support ${op} yet. Use a @mastra/core version the Platform supports, or retry after the Platform is updated.`,
      });
  }

  // The Platform sends store errors with 4xx statuses only. A 5xx with a body like one comes from
  // something in between, and doesn't say whether the call ran.
  const passthrough =
    status < 500 && body && !isProblem(response.contentType, body) ? storeError(body, detail) : undefined;
  if (passthrough) return { error: passthrough, outcome: 'not_run', transient: false };

  const reason = detail ?? (typeof body?.title === 'string' ? body.title : undefined) ?? snippet(text);
  if (status === 401 || status === 403) {
    const permission = context.operation.split('.')[0] === 'experiments' ? 'experiments:write' : 'datasets:write';
    return fail('not_run', false, {
      id: status === 401 ? 'DATASETS_STORAGE_UNAUTHORIZED' : 'DATASETS_STORAGE_FORBIDDEN',
      category: 'USER',
      text:
        status === 401
          ? `The Mastra Platform rejected the access token for ${op}: ${reason}`
          : `The access token can't run ${op}: ${reason}. Writes need the \`${permission}\` permission.`,
    });
  }
  if (status === 404) {
    return fail('not_run', false, {
      id: 'DATASETS_STORAGE_NOT_AVAILABLE',
      category: 'USER',
      text: `Mastra Platform datasets storage isn't available for this project: ${reason}. Datasets must be enabled for the organization.`,
    });
  }
  const unknown = status >= 500;
  return fail(unknown ? 'unknown' : 'not_run', unknown || status === 429, {
    id: HTTP_ERROR,
    category: 'THIRD_PARTY',
    text: `Mastra Platform request for ${op} failed (${status}): ${reason}${unknown ? '. A write may have been applied.' : ''}`,
  });
}

/**
 * Reads a 2xx answer. One that isn't JSON, has no own `result`, or has a result `matches` rejects (a
 * proxy page, a cut-off body, `null` from a write, too few items) doesn't say whether the call ran.
 * An explicit `result: null` from a lookup is a miss.
 */
export function decodeSuccess(
  context: Context,
  status: number,
  text: string,
  matches: (result: unknown) => boolean,
): { result: unknown } | Failure {
  const body = parseBody(text);
  if (body && Object.hasOwn(body, 'result') && matches(body.result)) return { result: body.result };
  return failure(context, 'unknown', true, {
    id: HTTP_ERROR,
    category: 'THIRD_PARTY',
    status,
    text: `The Mastra Platform answered \`${context.operation}\` (${status}) without a usable result: ${snippet(text)}. A write may have been applied.`,
  });
}

const NOT_SENT_CODES = new Set(['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN']);

/** Maps a fetch that got no response: a timeout, or a connection that failed or dropped. */
export function decodeFetchFailure(context: Context, cause: unknown, timeoutMs: number): Failure {
  if (cause instanceof Error && (cause.name === 'TimeoutError' || cause.name === 'AbortError')) {
    return failure(context, 'unknown', true, {
      id: 'DATASETS_STORAGE_TIMEOUT',
      category: 'THIRD_PARTY',
      text: `No answer from the Mastra Platform for \`${context.operation}\` in ${Math.round(timeoutMs / 1000)} s. A write may have been applied.`,
      cause,
    });
  }
  const code = errorCode(cause);
  const notSent = code !== undefined && NOT_SENT_CODES.has(code);
  return failure(context, notSent ? 'not_run' : 'unknown', true, {
    id: 'DATASETS_STORAGE_NETWORK',
    category: 'THIRD_PARTY',
    text: `Couldn't reach the Mastra Platform for \`${context.operation}\`${code ? ` (${code})` : ''}.${notSent ? '' : ' A write may have been applied.'}`,
    cause,
  });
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
  // Core's schema errors are rebuilt as their own classes so `instanceof` works as with a local store.
  if (body.name === 'SchemaValidationError' && Array.isArray(body.errors)) {
    return new SchemaValidationError(body.field as SchemaValidationError['field'], body.errors as FieldError[]);
  }
  if (body.name === 'SchemaUpdateValidationError' && Array.isArray(body.failingItems)) {
    return new SchemaUpdateValidationError(body.failingItems as SchemaUpdateValidationError['failingItems']);
  }
  // Plain errors, such as not found: same message and fields.
  if (body.name === 'Error') {
    const { name: _name, detail: _detail, ...fields } = body;
    return Object.assign(new Error(detail), fields);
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
