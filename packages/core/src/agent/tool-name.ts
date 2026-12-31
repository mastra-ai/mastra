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
 * Symbol under which a formatted execution-tools map carries the raw registration
 * keys it was built from. A symbol keeps it out of `Object.keys`/`entries` and out
 * of JSON, and enumerable so it survives a shallow copy (`{ ...tools }`) — the
 * provenance must not depend on the map's object identity.
 */
const RAW_TOOL_NAMES = Symbol('mastra.rawToolNames');

/**
 * Remember the raw registration keys a formatted tools map was built from.
 * Called by `Agent.convertTools` for the execution tools it returns, so durable
 * recovery can assert identity against the names the worker actually registered.
 * @internal
 */
export function recordRawToolNames(tools: Record<string, unknown>, rawNames: Iterable<string>): void {
  Object.defineProperty(tools, RAW_TOOL_NAMES, {
    value: new Set(rawNames),
    enumerable: true,
    configurable: true,
    writable: false,
  });
}

/**
 * The raw registration keys behind a formatted tools map, or `undefined` when the
 * map carries no provenance (was not produced by `Agent.convertTools`, or was
 * rebuilt without its symbol).
 * @internal
 */
export function rawToolNamesOf(tools: Record<string, unknown>): ReadonlySet<string> | undefined {
  const value = (tools as { [RAW_TOOL_NAMES]?: unknown })[RAW_TOOL_NAMES];
  return value instanceof Set ? (value as ReadonlySet<string>) : undefined;
}
