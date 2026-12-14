import type { ZodError } from 'zod';

import { HTTPException } from '../http-exception';
import type { StatusCode } from '../http-exception';
import type { ApiError } from '../types';

/**
 * Duck-typed interface for ZodError-like objects.
 * Note: Zod v4 uses PropertyKey[] (string | number | symbol) for path.
 */
export interface ZodErrorLike {
  issues: Array<{
    path: PropertyKey[];
    message: string;
  }>;
}

/**
 * Recognition for `ModelNotAllowedError` from `@mastra/core/agent-builder/ee`.
 *
 * Inlined as a duck check rather than imported so that `handleError` (wired
 * into every route) does not force a load-time dependency on the
 * `@mastra/core/agent-builder/ee` subpath. That subpath only ships in
 * `@mastra/core >= 1.34.0`; deploys whose bundled `@mastra/server` resolves
 * against an older core would otherwise crash at startup with
 * `ERR_MODULE_NOT_FOUND` on `@mastra/core/dist/agent-builder/ee/index.js`.
 */
const MODEL_NOT_ALLOWED_CODE = 'MODEL_NOT_ALLOWED';

interface ModelNotAllowedErrorLike extends Error {
  code: typeof MODEL_NOT_ALLOWED_CODE;
  allowed?: unknown;
  attempted?: unknown;
  offendingLabel?: string;
}

function isModelNotAllowedError(error: unknown): error is ModelNotAllowedErrorLike {
  return error instanceof Error && (error as { code?: unknown }).code === MODEL_NOT_ALLOWED_CODE;
}

// Input the caller sent failed a workflow or agent schema (including an agent's requestContextSchema),
// so it is a bad request, not a server fault.
const SCHEMA_VALIDATION_FAILED_CODES = new Set([
  'WORKFLOW_SCHEMA_VALIDATION_FAILED',
  'AGENT_REQUEST_CONTEXT_VALIDATION_FAILED',
]);

function isSchemaValidationError(error: unknown): error is Error {
  const id = (error as { id?: unknown } | undefined)?.id;
  return error instanceof Error && typeof id === 'string' && SCHEMA_VALIDATION_FAILED_CODES.has(id);
}

// A resume or time travel the run can't accept: another caller claimed it, it is still running,
// or it isn't waiting to be resumed.
const RUN_CLAIM_CONFLICT_CODES = new Set([
  'WORKFLOW_RESUME_ALREADY_CLAIMED',
  'AGENT_RESUME_ALREADY_CLAIMED',
  'AGENT_RUN_ID_ALREADY_CLAIMED',
  'WORKFLOW_RUN_NOT_SUSPENDED',
  'AGENT_RESUME_RUN_NOT_SUSPENDED',
  'AGENT_RESUME_ABORTED_RUN',
  'WORKFLOW_TIME_TRAVEL_ALREADY_CLAIMED',
  'WORKFLOW_TIME_TRAVEL_RUN_RUNNING',
]);

function isRunClaimConflictError(error: unknown): error is Error & { id: string } {
  return error instanceof Error && RUN_CLAIM_CONFLICT_CODES.has((error as { id?: unknown }).id as string);
}

/**
 * Durable agent errors for a request that conflicts with the run's state:
 * another execution owns the run, it is already being recovered, it lost a
 * concurrent claim, or it is suspended (recover). Matched by id, like the
 * other checks here, so the server doesn't depend on core exporting them.
 */
const DURABLE_RUN_CONFLICT_CODES = new Set([
  'DURABLE_AGENT_RUN_ACTIVE',
  'DURABLE_AGENT_RECOVER_RUN_ACTIVE_LOCALLY',
  'DURABLE_AGENT_RECOVER_ALREADY_IN_PROGRESS',
  'DURABLE_AGENT_RECOVER_RUN_SUSPENDED',
  'DURABLE_AGENT_RECOVER_RUN_NOT_ACTIVE',
  'DURABLE_AGENT_EXECUTION_CONFLICT',
]);

function isDurableRunConflictError(error: unknown): error is Error {
  const id = (error as { id?: unknown } | undefined)?.id;
  return error instanceof Error && typeof id === 'string' && DURABLE_RUN_CONFLICT_CODES.has(id);
}

// Storage refused a save of a workflow run because another instance took the run over.
const RUN_FENCE_CONFLICT_CODE = 'STORAGE_RUN_FENCE_CONFLICT';

/** The run named by the run fence conflict in `error` or its cause chain, if there is one. */
export function runFenceConflictRunId(error: unknown): string | undefined {
  let current: unknown = error;
  for (let depth = 0; depth < 8 && current && typeof current === 'object'; depth++) {
    const { id, code, details, cause } = current as { id?: unknown; code?: unknown; details?: any; cause?: unknown };
    if ((id === RUN_FENCE_CONFLICT_CODE || code === RUN_FENCE_CONFLICT_CODE) && typeof details?.runId === 'string') {
      return details.runId;
    }
    current = cause;
  }
  return undefined;
}

const FEEDBACK_REVIEW_STATUS_CONFLICT_CODE = 'OBSERVABILITY_UPDATE_FEEDBACK_REVIEW_STATUS_CONFLICT';

function isFeedbackReviewStatusConflictError(error: unknown): error is Error {
  return error instanceof Error && (error as { id?: unknown }).id === FEEDBACK_REVIEW_STATUS_CONFLICT_CODE;
}

/**
 * Matches the `OBSERVABILITY_STORAGE_*_NOT_IMPLEMENTED` MastraError the base
 * observability store throws for every optional method a store doesn't
 * implement. Checked by id (not `instanceof`) so it holds across duplicated
 * `@mastra/core` installs.
 */
function isObservabilityStorageNotImplementedError(error: unknown): error is Error {
  const id = error && typeof error === 'object' && 'id' in error ? error.id : undefined;
  return typeof id === 'string' && id.startsWith('OBSERVABILITY_STORAGE_') && id.endsWith('_NOT_IMPLEMENTED');
}

// Thread-branch refusals are a caller problem, not a server fault: branching unsupported is a
// missing capability (501, logged as a warning by adapters), a bad request or an unknown thread
// are the usual 400/404, and corrupt lineage or a lost concurrent mutation is a 409.
const THREAD_BRANCH_ERROR_STATUSES = {
  BRANCHING_UNSUPPORTED: 501,
  BRANCH_INVALID_REQUEST: 400,
  BRANCH_NOT_FOUND: 404,
  BRANCH_LINEAGE_CORRUPT: 409,
  BRANCH_MUTATION_CONFLICT: 409,
} as const satisfies Record<string, StatusCode>;

/**
 * Structural check for ZodError instances.
 *
 * Avoids `instanceof ZodError` because consumers can resolve `'zod'` to a
 * different package instance (e.g. `zod@^3`) than the one a server adapter is
 * bundled with (`zod@^4`). In that case `instanceof` is false and validation
 * errors fall through to a generic response that drops field-path information.
 *
 * See https://github.com/mastra-ai/mastra/issues/17167.
 */
export function isZodError(error: unknown): error is ZodError<any> {
  return (
    !!error &&
    typeof error === 'object' &&
    (error as { name?: unknown }).name === 'ZodError' &&
    Array.isArray((error as { issues?: unknown }).issues)
  );
}

/**
 * Formats a ZodError into a structured validation error response.
 * Returns an object with an error message and an array of field-specific issues.
 */
export function formatZodError(
  error: ZodErrorLike,
  context: string,
): { error: string; issues: Array<{ field: string; message: string }> } {
  const issues = error.issues.map(e => ({
    field: e.path.length > 0 ? e.path.map(p => String(p)).join('.') : 'root',
    message: e.message,
  }));

  return {
    error: `Invalid ${context}`,
    issues,
  };
}

// Helper to handle errors consistently
export function handleError(error: unknown, defaultMessage: string): never {
  if (isModelNotAllowedError(error)) {
    const body = {
      error: {
        code: error.code,
        message: error.message,
        allowed: error.allowed,
        attempted: error.attempted,
        offendingLabel: error.offendingLabel,
      },
    };
    const res = new Response(JSON.stringify(body), {
      status: 422,
      headers: { 'content-type': 'application/json' },
    });
    throw new HTTPException(422, {
      res,
      message: error.message,
      cause: error,
    });
  }

  // A losing concurrent resume or time travel, or a recover of a run that is live or suspended, is
  // a conflict on run state, not a malformed request, so it maps to 409 and clients can
  // distinguish it from a 400/500 and re-read the run.
  if (isRunClaimConflictError(error) || isDurableRunConflictError(error)) {
    const res = isRunClaimConflictError(error)
      ? new Response(JSON.stringify({ error: error.message, code: error.id }), {
          status: 409,
          headers: { 'content-type': 'application/json' },
        })
      : undefined;
    throw new HTTPException(409, {
      res,
      message: error.message,
      stack: error.stack,
      cause: error,
    });
  }

  // Another instance took the run over while this request drove it. The storage error names that
  // instance's claim, which the caller can't use, so it isn't passed on.
  const fencedRunId = runFenceConflictRunId(error);
  if (fencedRunId !== undefined) {
    const message = `Workflow run "${fencedRunId}" is now driven by another instance. Read the run for its current state.`;
    throw new HTTPException(409, {
      res: new Response(JSON.stringify({ error: message, code: RUN_FENCE_CONFLICT_CODE }), {
        status: 409,
        headers: { 'content-type': 'application/json' },
      }),
      message,
      cause: error,
    });
  }

  // The feedback row changed under a review-status update, so the caller re-reads and retries;
  // that is a conflict, not a broken store.
  if (isFeedbackReviewStatusConflictError(error)) {
    throw new HTTPException(409, {
      message: error.message,
      stack: error.stack,
      cause: error,
    });
  }

  // A Knowledge list cursor the store cannot decode, or a search word over the length cap, is a
  // bad request, not a store fault.
  if (
    isSchemaValidationError(error) ||
    (error instanceof Error &&
      (error.name === 'KnowledgeInvalidCursorError' || error.name === 'KnowledgeInvalidSearchError'))
  ) {
    throw new HTTPException(400, {
      message: error.message,
      stack: error.stack,
      cause: error,
    });
  }

  // Optional observability APIs (feedback, metrics, logs, scores, ...) throw
  // `*_NOT_IMPLEMENTED` on stores that don't support them. That's a missing
  // capability, not a server fault, so it maps to 501 — which server adapters
  // log as a warning instead of an error. The message is preserved because
  // clients match on it to detect unsupported operations. Clients should check
  // `GET /observability/capabilities` before calling optional routes.
  if (isObservabilityStorageNotImplementedError(error)) {
    throw new HTTPException(501, {
      message: error.message,
      stack: error.stack,
      cause: error,
    });
  }

  const branchCode = error && typeof error === 'object' ? (error as { id?: unknown }).id : undefined;
  if (typeof branchCode === 'string' && branchCode in THREAD_BRANCH_ERROR_STATUSES) {
    const status = THREAD_BRANCH_ERROR_STATUSES[branchCode as keyof typeof THREAD_BRANCH_ERROR_STATUSES];
    const message = error instanceof Error ? error.message : defaultMessage;
    throw new HTTPException(status, {
      res: Response.json({ error: { code: branchCode, message } }, { status }),
      message,
      cause: error,
    });
  }

  const apiError = error as ApiError;

  const apiErrorStatus = apiError.status || apiError.details?.status || 500;

  throw new HTTPException(apiErrorStatus as StatusCode, {
    message: apiError.message || defaultMessage,
    stack: apiError.stack,
    cause: apiError.cause,
  });
}
