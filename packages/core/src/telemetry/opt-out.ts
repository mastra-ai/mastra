// `on` is kept because Mastra Code accepted it before telemetry moved into core.
const DISABLED_VALUES = new Set(['1', 'true', 'yes', 'on']);
const DO_NOT_TRACK_UNSET_VALUES = new Set(['0', 'false']);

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

/** Whether a `DO_NOT_TRACK` value asks to turn telemetry off: any value except empty, `0` or `false`. */
export function parseDoNotTrack(value: string | undefined | null): boolean {
  const normalized = value?.trim().toLowerCase();
  return Boolean(normalized) && !DO_NOT_TRACK_UNSET_VALUES.has(normalized!);
}

export type TelemetrySettingSource = 'DO_NOT_TRACK' | 'MASTRA_TELEMETRY_DISABLED' | 'saved' | 'default';

export interface TelemetrySetting {
  enabled: boolean;
  /** What decided `enabled`. */
  source: TelemetrySettingSource;
}

export interface TelemetrySettingInput {
  DO_NOT_TRACK?: string | null;
  MASTRA_TELEMETRY_DISABLED?: string | null;
  /** The choice saved with `mastra telemetry disable|enable`, when there is one. */
  savedEnabled?: boolean;
}

/**
 * Decides whether telemetry is on. `DO_NOT_TRACK` turns it off; a set `MASTRA_TELEMETRY_DISABLED`
 * turns it off or back on; otherwise the saved choice applies; otherwise it is on.
 *
 * Pure and browser-safe, so Node products and the Studio browser share one decision.
 */
export function resolveTelemetrySetting(input: TelemetrySettingInput): TelemetrySetting {
  if (parseDoNotTrack(input.DO_NOT_TRACK)) {
    return { enabled: false, source: 'DO_NOT_TRACK' };
  }
  if (input.MASTRA_TELEMETRY_DISABLED?.trim()) {
    return { enabled: !parseTelemetryDisabled(input.MASTRA_TELEMETRY_DISABLED), source: 'MASTRA_TELEMETRY_DISABLED' };
  }
  if (input.savedEnabled !== undefined) {
    return { enabled: input.savedEnabled, source: 'saved' };
  }
  return { enabled: true, source: 'default' };
}
