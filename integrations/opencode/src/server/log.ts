const PREFIX = '[mastra-om]';
const warned = new Set<string>();

/**
 * Writes a warning to the OpenCode server log. Every hook and event handler reports failures
 * through here, because throwing into the host would fail the user's execution.
 */
export function warn(message: string, error?: unknown): void {
  const detail = error === undefined ? '' : `: ${error instanceof Error ? error.message : String(error)}`;
  console.warn(`${PREFIX} ${message}${detail}`);
}

/** Like {@link warn}, once per process for each message, for conditions every call would repeat. */
export function warnOnce(message: string): void {
  if (warned.has(message)) return;
  warned.add(message);
  warn(message);
}
