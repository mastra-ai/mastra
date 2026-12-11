// How large a request OpenCode lets a session send before it compacts. The context-window guard
// keeps Observational Memory's own blocking point under it. Read from
// packages/core/src/session/compaction.ts (`calculateCeiling`, `inputWindow`, `RESERVE_MIN`,
// `RESERVE_SHARE`) at @opencode/plugin 2.5.1.

/** Token limits of a model, as `ctx.model.list()` reports them. Unknown limits are 0 or missing. */
export interface ModelLimit {
  context?: number;
  input?: number;
}

/** Room OpenCode keeps for the reply when the model's window allows it. */
const RESERVE_MIN = 16_000;
/** Share of the window OpenCode keeps for the reply. */
const RESERVE_SHARE = 0.15;

/**
 * The largest request OpenCode sends to a model with `limit` before it compacts, assuming the
 * user left `compaction.buffer` at its default. The plugin context has no config API
 * (packages/plugin/src/promise/plugin.ts, `Context`), so a user-set buffer cannot be read and a
 * larger buffer makes OpenCode compact before the guard expects. `Infinity` when the window is unknown, because
 * then only a provider rejection limits the request.
 */
export function compactionCeiling(limit: ModelLimit | undefined): number {
  const window = inputWindow(limit);
  if (window <= 0) return Number.POSITIVE_INFINITY;
  return window - Math.max(Math.floor(window * RESERVE_SHARE), window >= 2 * RESERVE_MIN ? RESERVE_MIN : 0);
}

/**
 * The largest prompt the model takes, or 0 when unknown. An input limit above the context window
 * cannot be used in full, because the window also holds the reply.
 */
function inputWindow(limit: ModelLimit | undefined): number {
  const input = limit?.input ?? 0;
  const context = limit?.context ?? 0;
  return input > 0 && context > 0 ? Math.min(input, context) : input || context;
}
