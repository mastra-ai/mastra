const PREFIX = '[mastra-om]';
const warned = new Set<string>();

/**
 * Writes a warning to the console of the process that runs the OpenCode server, which loads
 * server plugins in-process (packages/plugin/src/source.node.ts). Every hook and event handler
 * reports failures through here, because throwing into the host would fail the user's execution.
 * The error object is passed as is so its stack and `cause` stay readable.
 */
export function warn(message: string, error?: unknown): void {
  if (error === undefined) console.warn(`${PREFIX} ${message}`);
  else console.warn(`${PREFIX} ${message}:`, error);
}

/** Like {@link warn}, once per process for each message, for conditions every call would repeat. */
export function warnOnce(message: string): void {
  if (warned.has(message)) return;
  warned.add(message);
  warn(message);
}
