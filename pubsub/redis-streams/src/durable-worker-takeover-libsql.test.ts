import { describe, it } from 'vitest';
import { runTakeoverCase, TAKEOVER_CASE_TIMEOUT_MS } from '../test-fixtures/durable-takeover.cases';
import type { TakeoverCase } from '../test-fixtures/durable-takeover.cases';

// The libSQL half of the COR-1469 takeover matrix (the Postgres half is in
// durable-worker-takeover.test.ts). Split by store so the two halves run as parallel Vitest files
// instead of one serial hour-glass: every case waits out the broker's 60s reclaim idle threshold.
// libSQL runs only the SIGKILL cases: the store-specific part is the same for both signals.
describe('durable agent worker takeover with a surviving API (COR-1469)', () => {
  it.each<TakeoverCase>([
    ['libsql', 'SIGKILL', false],
    ['libsql', 'SIGKILL', true],
  ])(
    'on %s, finishes the original caller after %s, already-running survivor: %s',
    runTakeoverCase,
    TAKEOVER_CASE_TIMEOUT_MS,
  );
});
