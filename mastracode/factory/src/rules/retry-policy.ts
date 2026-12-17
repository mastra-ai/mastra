import type { FactoryDispatchFailureCode } from '@internal/factory-contract';
import { factoryDispatchFailureMetadata } from './dispatch-errors.js';

export const MAX_ATTEMPTS = 5;
export const MAX_BACKOFF_MS = 60_000;

// Rescheduling a failure that can never succeed only delays the moment a person sees why.
export function isTerminalFailure(attempts: number, failureCode: FactoryDispatchFailureCode): boolean {
  const failure = factoryDispatchFailureMetadata(failureCode);
  return (
    attempts >= (failureCode === 'run_incomplete' ? 2 : MAX_ATTEMPTS) ||
    !failure.canRetry ||
    failure.autoRetry === false
  );
}

export function retryAt(now: Date, attempts: number): Date {
  return new Date(now.getTime() + Math.min(1_000 * 2 ** Math.max(0, attempts - 1), MAX_BACKOFF_MS));
}
