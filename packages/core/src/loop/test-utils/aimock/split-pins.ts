import { describe, it } from 'vitest';
import { RUN_STATE_MODES } from '../../../agent/durable/run-state-modes';
import type { RunStateFieldMode } from '../../../agent/durable/run-state-modes';
import type { RunRegistryEntry } from '../../../agent/durable/types';

/** Engines a lost-state pin runs on: the single-process control and the split shape that loses the field. */
export type PinEngine = 'evented' | 'split' | 'split-handoff';

const DEFAULT_PIN_DEADLINE_MS = 20_000;
const VITEST_HEADROOM_MS = 5_000;

async function withDeadline(run: Promise<void>, ms: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      run,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`pin body did not finish within ${ms}ms`)), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Waits for a pin's prerequisite and throws a plain `Error` when it never holds, so a missing prerequisite
 * can't pass as the pinned loss (which `pinLostState` only counts from an assertion).
 */
export async function waitForPrerequisite(
  description: string,
  holds: () => Promise<boolean> | boolean,
  { timeout = 5_000, interval = 50 }: { timeout?: number; interval?: number } = {},
): Promise<void> {
  const deadline = Date.now() + timeout;
  while (!(await holds())) {
    if (Date.now() >= deadline) throw new Error(`prerequisite not met within ${timeout}ms: ${description}`);
    await new Promise(resolve => setTimeout(resolve, interval));
  }
}

function isAssertionError(error: unknown): boolean {
  return error instanceof Error && (error.name === 'AssertionError' || error.constructor.name === 'AssertionError');
}

/**
 * Pins a run-state field the mode table marks `dropped`: the same body runs on the single-process
 * `evented` engine (must pass, so the body tests a real feature) and on a split shape as `it.fails` (passes
 * only while another instance still loses the field). Once a later wave fixes the field, the split
 * test starts passing, `it.fails` reports it, and the pin and the table row are updated together.
 *
 * A split run that fails with anything other than an assertion (a harness crash, a hang) does not
 * count as the pinned loss: the error is logged and swallowed, which makes `it.fails` report a failure.
 * The body runs under its own deadline, below Vitest's, so a hang is caught here rather than counted
 * as the expected failure. Bodies must check prerequisites by throwing a plain `Error`, keeping
 * assertions for the lost value itself.
 */
export function pinLostState(
  field: keyof RunRegistryEntry,
  title: string,
  body: (engine: PinEngine) => Promise<void>,
  {
    shape = 'split',
    timeout,
  }: {
    /** `split-handoff` for state that survives while one instance runs every step but not a move between steps. */
    shape?: 'split' | 'split-handoff';
    timeout?: number;
  } = {},
): void {
  const row = RUN_STATE_MODES[field] as RunStateFieldMode;
  if (row.status !== 'dropped' || !row.ticket) {
    throw new Error(`pinLostState: run-state field "${field}" is not marked dropped with a ticket`);
  }
  const deadline = timeout ?? DEFAULT_PIN_DEADLINE_MS;
  describe(`${field} is lost on another instance (${row.ticket})`, () => {
    it(`${title} [evented]`, () => withDeadline(body('evented'), deadline), deadline + VITEST_HEADROOM_MS);
    it.fails(
      `${title} [${shape}]`,
      async () => {
        try {
          await withDeadline(body(shape), deadline);
        } catch (error) {
          if (isAssertionError(error)) throw error;
          console.error(`pinLostState(${field}): split run failed without an assertion`, error);
        }
      },
      deadline + VITEST_HEADROOM_MS,
    );
  });
}
