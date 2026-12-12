// OpenCode's compaction ceiling, from packages/core/src/session/compaction.ts (`calculateCeiling`)
// at @opencode/plugin 2.5.1.

/** Unknown limits are 0 or missing. */
export interface ModelLimit {
  context?: number;
  input?: number;
}

const RESERVE_MIN = 16_000;
const RESERVE_SHARE = 0.15;

/**
 * Assumes the default `compaction.buffer`: the plugin context cannot read config, so a larger
 * user buffer compacts earlier than the guard expects. `Infinity` for an unknown window.
 */
export function compactionCeiling(limit: ModelLimit | undefined): number {
  const window = inputWindow(limit);
  if (window <= 0) return Number.POSITIVE_INFINITY;
  return window - Math.max(Math.floor(window * RESERVE_SHARE), window >= 2 * RESERVE_MIN ? RESERVE_MIN : 0);
}

function inputWindow(limit: ModelLimit | undefined): number {
  const input = limit?.input ?? 0;
  const context = limit?.context ?? 0;
  return input > 0 && context > 0 ? Math.min(input, context) : input || context;
}
