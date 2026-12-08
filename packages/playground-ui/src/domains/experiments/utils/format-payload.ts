/** A payload as copyable text: strings as they are, anything else as indented JSON, `-` when absent. */
export function formatPayload(value: unknown): string {
  if (value === null || value === undefined) return '-';
  if (typeof value === 'string') return value;
  return JSON.stringify(value, null, 2);
}
