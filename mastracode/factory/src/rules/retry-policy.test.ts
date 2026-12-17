import { describe, expect, it } from 'vitest';

import { isTerminalFailure, MAX_ATTEMPTS, retryAt } from './retry-policy.js';

describe('isTerminalFailure', () => {
  it('runs a retryable failure again until its fifth attempt', () => {
    for (let attempt = 1; attempt < MAX_ATTEMPTS; attempt++)
      expect(isTerminalFailure(attempt, 'run_failed')).toBe(false);
    expect(isTerminalFailure(MAX_ATTEMPTS, 'run_failed')).toBe(true);
  });

  it('runs a run that ended without its outcome once more only', () => {
    expect(isTerminalFailure(1, 'run_incomplete')).toBe(false);
    expect(isTerminalFailure(2, 'run_incomplete')).toBe(true);
  });

  it('stops at once on a failure no retry fixes, or one a person must retry', () => {
    expect(isTerminalFailure(1, 'run_overdue')).toBe(true);
    expect(isTerminalFailure(1, 'run_configuration_invalid')).toBe(true);
    expect(isTerminalFailure(1, 'run_provider_limited')).toBe(true);
    expect(isTerminalFailure(1, 'factory_org_key_missing')).toBe(true);
  });
});

describe('retryAt', () => {
  it('doubles the wait from one second each attempt, up to a minute', () => {
    const now = new Date('2030-01-01T00:00:00.000Z');
    const waits = [1, 2, 3, 6, 7, 20].map(attempt => retryAt(now, attempt).getTime() - now.getTime());
    expect(waits).toEqual([1_000, 2_000, 4_000, 32_000, 60_000, 60_000]);
  });
});
