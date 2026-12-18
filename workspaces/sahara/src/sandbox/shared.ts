// What the sandbox, its processes and its filesystem share: the labels the
// adapter finds things by, the wait for a call that is to be sent again, and
// how a shell line is quoted.
import { createHash } from 'node:crypto';

import { ApiError, TransportError, ids } from '@sahara-sh/client';

/**
 * The label every sandbox the adapter creates carries. Its value is a hash of
 * the logical id, so that a later process with the same id finds the sandbox
 * again: a label value is at most 63 bytes, and the hash is the same length
 * whatever the id.
 */
export const SANDBOX_LABEL = 'mastra-sandbox';

/** The label of a snapshot that `snapshot()` took: a hash of the checkpoint's name. */
export const CHECKPOINT_LABEL = 'mastra-checkpoint';

/** The label of a snapshot that says when it was taken, in milliseconds since 1970, so that the newest is found. */
export const TAKEN_LABEL = 'mastra-taken';

// How long one call that waits is asked to hold. A wait with no bound of the
// caller's is made of such calls, one after another, for as long as it takes.
//
// Design, paces: the install holds one wait for 60 seconds at most
// (`READY_WITHIN`), so this asks for what it will give.
export const STEP_MS = 60_000;

/** The label value for a name: a hash of it, in the letters of a Sahara id. */
export function keyOf(kind: string, name: string): string {
  return ids.unique(createHash('sha256').update(`mastra:${kind}:${name}`, 'utf8').digest().subarray(0, 16));
}

/**
 * How long to wait before a call that failed is sent again, or undefined when
 * it is not to be sent again as it is. A call with no answer is sent again at
 * once: it has already waited out the client's patience. One the install
 * refused for now is sent again after the wait the install named, and only
 * then: a refusal that names none is the install's answer.
 */
export function againAfter(error: unknown): number | undefined {
  if (error instanceof TransportError) {
    return 0;
  }
  if (
    error instanceof ApiError &&
    (error.kind === 'unavailable' || error.kind === 'overloaded' || error.kind === 'not_ready') &&
    error.retryAfterMs !== null
  ) {
    return error.retryAfterMs;
  }
  return undefined;
}

/** Whether `error` is the install's answer of this kind, and of this reason when one is named. */
export function answered(error: unknown, kind: ApiError['kind'], reason?: string): error is ApiError {
  return error instanceof ApiError && error.kind === kind && (reason === undefined || error.reason === reason);
}

/** Whether `error` is the install's answer for this reason, whatever its kind. */
export function refused(error: unknown, reason: string): error is ApiError {
  return error instanceof ApiError && error.reason === reason;
}

/** One argument of a POSIX shell line, quoted so that the shell takes it as it is. */
export function quote(argument: string): string {
  return `'${argument.replaceAll("'", `'\\''`)}'`;
}

export function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

/** A promise and the function that settles it. */
export interface Gate {
  readonly opened: Promise<void>;
  open(): void;
}

export function gate(): Gate {
  let open = (): void => undefined;
  const opened = new Promise<void>(resolve => {
    open = resolve;
  });
  return { opened, open };
}
