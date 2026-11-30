/**
 * Canonical tool-name formatting shared by execution and durable recovery.
 *
 * `Agent.formatTools` renames registered tools to satisfy provider naming rules.
 * Durable recovery must find a persisted call-time toolset tool under that
 * canonical execution name, so both paths use this one pure helper instead of
 * duplicating the transformation (#31272).
 *
 * Because the formatting is many-to-one (`tickets.lookup-ticket` and
 * `tickets/lookup-ticket` both become `tickets_lookup-ticket`), the canonical
 * keys alone cannot prove that the exact registered tool is present. Recovery
 * therefore checks the pre-format registration keys, which `formatTools`' caller
 * records here.
 *
 * Kept out of the publicly wildcard-exported `agent/utils.ts`: it is an internal
 * detail, not public API.
 */
const INVALID_CHAR_REGEX = /[^a-zA-Z0-9_\-]/g;
const STARTING_CHAR_REGEX = /[a-zA-Z_]/;
const MAX_TOOL_NAME_LENGTH = 63;

/**
 * Replace characters outside `[a-zA-Z0-9_-]` with `_`, prefix `_` when the name
 * does not start with a letter or underscore, then truncate to 63 characters.
 * Idempotent: an already-canonical name is returned unchanged.
 */
export function formatToolName(name: string): string {
  let formatted = name.replace(INVALID_CHAR_REGEX, '_');
  if (!STARTING_CHAR_REGEX.test(formatted[0] ?? '')) {
    formatted = `_${formatted}`;
  }
  return formatted.slice(0, MAX_TOOL_NAME_LENGTH);
}

/**
 * The pre-format registration keys behind each formatted execution-tool map,
 * keyed by the map identity. `formatToolName` is many-to-one, so a canonical key
 * can belong to a different raw tool; only the raw keys distinguish them.
 */
const rawToolNamesByTools = new WeakMap<Record<string, unknown>, ReadonlySet<string>>();

/**
 * Remember the raw registration keys a formatted tools map was built from.
 * Called by `Agent.convertTools` for the execution tools it returns, so durable
 * recovery can assert identity against the names the worker actually registered.
 * @internal
 */
export function recordRawToolNames(tools: Record<string, unknown>, rawNames: Iterable<string>): void {
  rawToolNamesByTools.set(tools, new Set(rawNames));
}

/**
 * The raw registration keys behind a formatted tools map, or `undefined` when the
 * map was not produced by `Agent.convertTools`.
 * @internal
 */
export function rawToolNamesOf(tools: Record<string, unknown>): ReadonlySet<string> | undefined {
  return rawToolNamesByTools.get(tools);
}
