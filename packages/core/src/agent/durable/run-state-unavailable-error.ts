import { ErrorCategory, ErrorDomain, MastraError } from '../../error';
import { RUN_STATE_MODES } from './run-state-modes';
import type { RunStateFieldMode, RunStateMode } from './run-state-modes';
import type { RunRegistryEntry } from './types';

/**
 * The process running a durable step could not get a piece of run state it needs (see
 * `run-state-modes.ts`). Thrown instead of running the step with the state missing or defaulted.
 * `mode` and `source` come from the field's row in the mode table; `processId` is the process that
 * tried to rebuild it.
 */
export class DurableRunStateUnavailableError extends MastraError {
  readonly field: keyof RunRegistryEntry;
  readonly mode: RunStateMode;
  readonly source?: string;
  readonly processId?: number;

  constructor({
    field,
    id,
    text,
    category = ErrorCategory.SYSTEM,
    details,
    cause,
    source: sourceOverride,
  }: {
    field: keyof RunRegistryEntry;
    id: Uppercase<string>;
    text: string;
    category?: ErrorCategory;
    details?: Record<string, string | number | boolean>;
    cause?: unknown;
    /** Where this particular value came from, when more specific than the field's row (e.g. `processor:<id>`). */
    source?: string;
  }) {
    const row = RUN_STATE_MODES[field] as RunStateFieldMode;
    const mode = row.mode;
    const source = sourceOverride ?? row.source;
    const processId = typeof process === 'undefined' ? undefined : process.pid;
    super(
      {
        id,
        domain: ErrorDomain.AGENT,
        category,
        text,
        details: {
          ...details,
          field,
          mode,
          ...(source ? { source } : {}),
          ...(processId === undefined ? {} : { processId }),
        },
      },
      cause,
    );
    this.name = 'DurableRunStateUnavailableError';
    this.field = field;
    this.mode = mode;
    this.source = source;
    this.processId = processId;
  }
}
