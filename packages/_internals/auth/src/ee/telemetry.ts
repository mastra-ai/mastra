export type EEEventName = 'ee_license_check' | 'ee_feature_used';

type EETelemetryBridge = {
  captureEEEvent?: (event: EEEventName, properties?: Record<string, unknown>) => void;
};

const EE_TELEMETRY_BRIDGE = Symbol.for('mastra.eeTelemetryBridge');

function getTelemetryBridge(): EETelemetryBridge | undefined {
  return (globalThis as typeof globalThis & { [EE_TELEMETRY_BRIDGE]?: EETelemetryBridge })[EE_TELEMETRY_BRIDGE];
}

export function captureEEEvent(event: EEEventName, properties?: Record<string, unknown>): void {
  getTelemetryBridge()?.captureEEEvent?.(event, properties);
}

export function resetEETelemetryForTests(): void {}
