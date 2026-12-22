const DISABLED_VALUES = new Set(['1', 'true', 'yes']);

/**
 * Whether a `MASTRA_TELEMETRY_DISABLED` value asks to turn telemetry off.
 *
 * Pure and browser-safe, so Node products and the Studio browser share one parser.
 */
export function parseTelemetryDisabled(value: string | undefined | null): boolean {
  if (!value) {
    return false;
  }
  return DISABLED_VALUES.has(value.trim().toLowerCase());
}
