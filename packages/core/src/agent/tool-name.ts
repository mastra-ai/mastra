/**
 * Canonical tool-name formatting shared by execution and durable recovery.
 *
 * `Agent.formatTools` renames registered tools to satisfy provider naming rules.
 * Durable recovery compares persisted call-time toolset names against those
 * canonical execution-tool keys, so both paths must use this one pure helper
 * instead of duplicating the transformation (#31272).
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
