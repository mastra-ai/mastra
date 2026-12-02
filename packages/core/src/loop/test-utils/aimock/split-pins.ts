import { describe, it } from 'vitest';
import { RUN_STATE_MODES } from '../../../agent/durable/run-state-modes';
import type { RunStateFieldMode } from '../../../agent/durable/run-state-modes';
import type { RunRegistryEntry } from '../../../agent/durable/types';

/** Engines a lost-state pin runs on: the single-process control and the split shape that loses the field. */
export type PinEngine = 'evented' | 'split' | 'split-handoff';

function isAssertionError(error: unknown): boolean {
  return error instanceof Error && (error.name === 'AssertionError' || error.constructor.name === 'AssertionError');
}

/**
 * Pins a run-state field the mode table marks `dropped`: the same body runs on the single-process
 * `evented` engine (must pass, so the body tests a real feature) and on a split shape as `it.fails` (passes
 * only while another instance still loses the field). Once a later wave fixes the field, the split
 * test starts passing, `it.fails` reports it, and the pin and the table row are updated together.
 *
 * A split run that fails with anything other than an assertion (a harness crash, a timeout) does not
 * count as the pinned loss: the error is logged and swallowed, which makes `it.fails` report a failure.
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
  describe(`${field} is lost on another instance (${row.ticket})`, () => {
    it(`${title} [evented]`, () => body('evented'), timeout);
    it.fails(
      `${title} [${shape}]`,
      async () => {
        try {
          await body(shape);
        } catch (error) {
          if (isAssertionError(error)) throw error;
          console.error(`pinLostState(${field}): split run failed without an assertion`, error);
        }
      },
      timeout,
    );
  });
}
