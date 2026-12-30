import type { FactoryDispatchFailureCode, FactoryRuleRejectionCode } from '@internal/factory-contract';
import { factoryDispatchFailureMetadata, isFactoryDispatchFailureCode } from './dispatch-errors.js';

/** Attempts a failed run gets before it waits for a person. */
export const MAX_RUN_ATTEMPTS = 5;
/** The longest wait between two attempts of a run. */
export const MAX_RUN_BACKOFF_MS = 60_000;

/** When attempt `attempt + 1` may start: 1 s after the first failure, doubling up to a minute. */
export function retryBackoff(now: Date, attempt: number): Date {
  return new Date(now.getTime() + Math.min(1_000 * 2 ** Math.max(0, attempt - 1), MAX_RUN_BACKOFF_MS));
}

// Rescheduling a failure that can never succeed only delays the moment a person sees why.
/** Whether no attempt follows attempt `attempt`, which failed with `failureCode`. */
export function isTerminalFailure(attempt: number, failureCode: FactoryDispatchFailureCode): boolean {
  const failure = factoryDispatchFailureMetadata(failureCode);
  return (
    attempt >= (failureCode === 'run_incomplete' ? 2 : MAX_RUN_ATTEMPTS) ||
    !failure.canRetry ||
    failure.autoRetry === false
  );
}

/**
 * Whether a phase run whose attempt `attempt` failed with `code` gets no further attempt: when the
 * caller already knows none can follow, the failure is a board rule's refusal, or the dispatch
 * failure's own policy says so.
 */
export function isTerminalRunFailure(failure: {
  attempt: number;
  code: FactoryDispatchFailureCode | FactoryRuleRejectionCode;
  terminal: boolean;
}): boolean {
  return (
    failure.terminal || !isFactoryDispatchFailureCode(failure.code) || isTerminalFailure(failure.attempt, failure.code)
  );
}
