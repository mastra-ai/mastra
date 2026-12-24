import { createHash } from 'node:crypto';
import os from 'node:os';
import { PostHog } from 'posthog-node';
import type { PostHogOptions } from 'posthog-node';
import { getSavedTelemetryEnabled, getTelemetryDistinctId, saveTelemetryEnabled } from './identity';
import { resolveTelemetrySetting } from './opt-out';
import type { TelemetrySetting } from './opt-out';

const POSTHOG_API_KEY = 'phc_SBLpZVAB6jmHOct9CABq3PF0Yn5FU3G2FgT4xUr2XrT';
const POSTHOG_HOST = 'https://us.posthog.com';
const DEBUG_VALUES = new Set(['1', 'true', 'yes', 'on']);

let client: PostHog | undefined;

type TelemetryTransport = Pick<PostHogOptions, 'host' | 'fetch'>;
let testTransport: TelemetryTransport | undefined;

/** Points the shared client at a loopback sink instead of PostHog. Tests only. */
export function __setTelemetryTransportForTests(transport?: TelemetryTransport): void {
  testTransport = transport;
  client = undefined;
}

export type EEEventName = 'ee_license_check' | 'ee_feature_used';

/**
 * Every event Mastra products send. New events are added here first so the whole set stays
 * reviewable in one place.
 */
export type TelemetryEventName =
  | EEEventName
  | 'mastra_model_token_usage'
  | 'mastra_model_token_usage_v2'
  | 'mastra_feature_usage'
  | 'cli_session_start'
  | 'cli_command'
  | 'cli_observability_selected'
  | 'cli_create_mode_selected'
  | 'cli_model_provider_selected'
  | 'cli_template_used'
  | 'cli_observability_outcome'
  | 'cli_create_post_setup'
  | 'cli_gateway_outcome'
  | 'cli_dev_session_end'
  | 'mastracode_session_started'
  | 'mastracode_prompt_submitted'
  | 'mastracode_thread_changed'
  | 'mastracode_model_changed'
  | 'mastracode_command_used'
  | 'mastracode_interactive_prompt_shown'
  | 'sf_create_started'
  | 'sf_create_completed'
  | 'factory_web_activity';

export interface TelemetryCaptureOptions {
  /** Verified organization id from the calling request; overrides `MASTRA_ORGANIZATION_ID`. */
  orgId?: string;
  /** Verified project id from the calling request; overrides `MASTRA_PROJECT_ID`. */
  projectId?: string;
}

export function hashTelemetryValue(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

/**
 * Whether telemetry is on and what decided it: `DO_NOT_TRACK`, then `MASTRA_TELEMETRY_DISABLED`,
 * then the choice saved with `mastra telemetry disable|enable`, then the default (on).
 */
export function getTelemetrySetting(env: NodeJS.ProcessEnv = process.env): TelemetrySetting {
  return resolveTelemetrySetting({
    DO_NOT_TRACK: env['DO_NOT_TRACK'],
    MASTRA_TELEMETRY_DISABLED: env['MASTRA_TELEMETRY_DISABLED'],
    savedEnabled: getSavedTelemetryEnabled(),
  });
}

export function isTelemetryEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return getTelemetrySetting(env).enabled;
}

/** Saves the telemetry choice for every Mastra product on this machine. Environment variables still override it. */
export function setTelemetryEnabled(enabled: boolean): boolean {
  return saveTelemetryEnabled(enabled);
}

function isDebugEnabled(): boolean {
  const flag = process.env['MASTRA_TELEMETRY_DEBUG']?.trim() || process.env['MASTRACODE_ANALYTICS_DEBUG']?.trim() || '';
  return DEBUG_VALUES.has(flag.toLowerCase());
}

function debugTelemetry(event: TelemetryEventName, outcome: string): void {
  if (!isDebugEnabled()) {
    return;
  }
  try {
    process.stderr.write(`[mastra telemetry] ${event}: ${outcome}\n`);
  } catch {
    // Debug output must never affect the caller.
  }
}

function environmentValue(name: string): string | undefined {
  return process.env[name]?.trim() || undefined;
}

function getCommonProperties(options?: TelemetryCaptureOptions): Record<string, unknown> {
  const orgId = options?.orgId?.trim() || environmentValue('MASTRA_ORGANIZATION_ID');
  const projectId = options?.projectId?.trim() || environmentValue('MASTRA_PROJECT_ID');
  return {
    mastra_version: process.env['npm_package_version'] || 'unknown',
    os: process.platform,
    os_version: os.release(),
    node_version: process.version,
    platform: process.arch,
    ...(orgId ? { platform_org_id: orgId } : {}),
    ...(projectId ? { platform_project_id: projectId } : {}),
    platform_hosted: Boolean(environmentValue('MASTRA_DEPLOYMENT_ID')),
    $process_person_profile: false,
  };
}

function getClient(): PostHog | undefined {
  if (!isTelemetryEnabled()) {
    return undefined;
  }

  if (!client) {
    client = new PostHog(POSTHOG_API_KEY, {
      host: testTransport?.host ?? POSTHOG_HOST,
      ...(testTransport?.fetch ? { fetch: testTransport.fetch } : {}),
      flushAt: 1,
      flushInterval: 0,
      disableGeoip: true,
    });
  }

  return client;
}

function buildMessage(
  event: TelemetryEventName,
  properties?: Record<string, unknown>,
  options?: TelemetryCaptureOptions,
): { distinctId: string; event: TelemetryEventName; properties: Record<string, unknown> } {
  return {
    distinctId: getTelemetryDistinctId(),
    event,
    properties: {
      ...properties,
      ...getCommonProperties(options),
    },
  };
}

/**
 * Sends an anonymous product event through the shared client. Fire-and-forget: this never
 * throws and never affects the caller's behavior.
 */
export function captureProductEvent(
  event: TelemetryEventName,
  properties?: Record<string, unknown>,
  options?: TelemetryCaptureOptions,
): void {
  try {
    const posthog = getClient();
    if (!posthog) {
      return;
    }
    posthog.capture(buildMessage(event, properties, options));
    debugTelemetry(event, 'queued');
  } catch {
    debugTelemetry(event, 'failed');
    // Telemetry must never affect product behavior.
  }
}

/** Sends an event right away and resolves once delivery finished, for work before exit. */
export async function captureProductEventImmediate(
  event: TelemetryEventName,
  properties?: Record<string, unknown>,
  options?: TelemetryCaptureOptions,
): Promise<void> {
  try {
    const posthog = getClient();
    if (!posthog) {
      return;
    }
    await posthog.captureImmediate(buildMessage(event, properties, options));
    debugTelemetry(event, 'sent');
  } catch {
    debugTelemetry(event, 'failed');
    // Telemetry must never affect product behavior.
  }
}

export const captureTelemetryEvent = captureProductEvent;
export const captureTelemetryEventImmediate = captureProductEventImmediate;
export const captureEEEvent = captureProductEvent;

/** Waits up to `timeoutMs` for queued events to be delivered. Never throws. */
export async function flushTelemetry(timeoutMs = 2000): Promise<void> {
  try {
    const current = client;
    if (!current) {
      return;
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      current.flush(),
      new Promise<void>(resolve => {
        timer = setTimeout(resolve, timeoutMs);
      }),
    ]);
    clearTimeout(timer);
  } catch {
    // Telemetry must never affect the caller's shutdown.
  }
}

/** Flushes and closes the shared client. Never throws. */
export async function shutdownTelemetry(timeoutMs?: number): Promise<void> {
  try {
    const current = client;
    if (!current) {
      return;
    }
    await current.shutdown(timeoutMs);
  } catch {
    // Telemetry must never affect the caller's shutdown.
  } finally {
    client = undefined;
  }
}

/**
 * Evaluates a PostHog feature flag for the install id, or an explicit platform identity when
 * given. Fails closed when telemetry is disabled or evaluation fails.
 */
export async function isProductFeatureEnabled(
  flag: string,
  options?: { distinctId?: string; groups?: Record<string, string> },
): Promise<boolean> {
  try {
    const posthog = getClient();
    if (!posthog) {
      return false;
    }
    const flags = await posthog.evaluateFlags(options?.distinctId ?? getTelemetryDistinctId(), {
      groups: options?.groups,
      flagKeys: [flag],
    });
    return flags.getFlag(flag) === true;
  } catch {
    return false;
  }
}

export function resetEETelemetryForTests(): void {
  client = undefined;
}
