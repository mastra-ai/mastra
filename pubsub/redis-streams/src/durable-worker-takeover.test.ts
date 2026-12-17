import { describe, it } from 'vitest';
import { runTakeoverCase, TAKEOVER_CASE_TIMEOUT_MS } from '../test-fixtures/durable-takeover.cases';
import type { TakeoverCase } from '../test-fixtures/durable-takeover.cases';

// Runs on every store with workflow step guards (libSQL since COR-1596). Without guards,
// orchestration events stay local and a dead worker's step can't be reclaimed. The libSQL cases
// live in durable-worker-takeover-libsql.test.ts so the two stores run as parallel test files;
// libSQL runs only the SIGKILL cases: the store-specific part is the same for both signals, and
// each case takes over a minute.
describe('durable agent worker takeover with a surviving API (COR-1469)', () => {
  it.each<TakeoverCase>([
    ['pg', 'SIGTERM', false],
    ['pg', 'SIGKILL', false],
    ['pg', 'SIGTERM', true],
    ['pg', 'SIGKILL', true],
  ])(
    'on %s, finishes the original caller after %s, already-running survivor: %s',
    runTakeoverCase,
    TAKEOVER_CASE_TIMEOUT_MS,
  );
});
