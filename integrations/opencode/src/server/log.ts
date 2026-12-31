const PREFIX = '[mastra-om]';
const warned = new Set<string>();

/** Hooks and handlers report failures here instead of throwing into the host. */
export function warn(message: string, error?: unknown): void {
  if (error === undefined) console.warn(`${PREFIX} ${message}`);
  else console.warn(`${PREFIX} ${message}:`, error);
}

export function warnOnce(message: string): void {
  if (warned.has(message)) return;
  warned.add(message);
  warn(message);
}

export function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function isAbort(error: unknown, signal?: AbortSignal): boolean {
  return signal?.aborted === true || (error instanceof Error && error.name === 'AbortError');
}
