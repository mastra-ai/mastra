import {
  captureProductEvent,
  flushTelemetry,
  getTelemetryDistinctId,
  isProductFeatureEnabled,
  isTelemetryEnabled,
  shutdownTelemetry,
} from '@mastra/core/telemetry';
import type { TelemetryEventName } from '@mastra/core/telemetry';
import { getPackageManager } from '../commands/utils.js';

/**
 * The only command options that are ever sent. Add an option here only if its value can't contain
 * a secret: no keys, tokens, env values, or free-form arguments.
 */
const COMMAND_ARG_KEYS = [
  'components',
  'debug',
  'default',
  'default_template',
  'dir',
  'env',
  'envFile',
  'example',
  'force',
  'git',
  'hasConfig',
  'hasEnvFile',
  'hasInput',
  'hasOrg',
  'hasProject',
  'has_org',
  'headless',
  'json',
  'llm',
  'mcp',
  'mode',
  'no_platform',
  'observability',
  'positionalCount',
  'positionalPresent',
  'preflight',
  'region',
  'root',
  'scorerName',
  'skills',
  'skipBuild',
  'skipPreflight',
  'strict',
  'studio',
  'targetApi',
  'tools',
  'version_tag',
  'workers',
  'yes',
] as const;

type CommandArgKey = (typeof COMMAND_ARG_KEYS)[number];

/** Rejects objects with any other key, such as a command's raw options. */
type CommandArgs<Args> = Args & { [Key in Exclude<keyof Args, CommandArgKey>]: never };

function pickCommandArgs(args: object): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(args).filter(([key]) => (COMMAND_ARG_KEYS as readonly string[]).includes(key)),
  );
}

/**
 * Errors can quote a URL the user passed, so drop its query string, or all of it when it may hold
 * credentials. Where those end is ambiguous: passwords can contain `/` or `?`, and queries `@`.
 */
function stripUrlSecrets(message: string): string {
  return message.replace(/:\/\/\S+/g, url => (url.includes('@') ? '://[redacted]' : url.replace(/[?#].*/, '')));
}

interface CommandData {
  command: string;
  args?: Record<string, unknown>;
  durationMs?: number;
  status: 'success' | 'error';
  error?: string;
}

export type CLI_ORIGIN = 'mastra-cloud' | 'oss';

/** Applies the global `--no-telemetry` flag by turning on the shared opt-out before any tracking. */
export function applyCliTelemetryFlags(argv: readonly string[] = process.argv): void {
  if (argv.includes('--no-telemetry')) {
    process.env.MASTRA_TELEMETRY_DISABLED = '1';
  }
}

/**
 * Bucket the Mastra platform API host into coarse labels for analytics.
 *
 * We report the *category* of API surface a deploy is talking to (cloud,
 * staging, localhost, custom, unknown) rather than the raw host, so
 * self-hosted or internal domains are never leaked to telemetry.
 */
export function bucketApiHost(apiUrl: string): 'cloud' | 'staging' | 'localhost' | 'custom' | 'unknown' {
  try {
    const { host, hostname } = new URL(apiUrl);
    if (hostname === 'localhost' || hostname === '127.0.0.1') return 'localhost';
    if (host === 'staging.mastra.cloud' || host.endsWith('.staging.mastra.cloud')) return 'staging';
    if (host === 'platform.mastra.ai' || host === 'mastra.cloud' || host.endsWith('.mastra.cloud')) return 'cloud';
    return 'custom';
  } catch {
    return 'unknown';
  }
}

let analyticsInstance: PosthogAnalytics | null = null;

export function getAnalytics(): PosthogAnalytics | null {
  return analyticsInstance;
}

export function setAnalytics(instance: PosthogAnalytics): void {
  analyticsInstance = instance;
}

export class PosthogAnalytics {
  private sessionId: string = '';
  private enabled = false;
  private version: string;
  private packageManager: string = '';

  constructor({ version }: { version: string }) {
    this.version = version;

    if (!isTelemetryEnabled()) {
      return;
    }

    this.enabled = true;
    this.packageManager = getPackageManager();
    this.sessionId = globalThis.crypto.randomUUID();

    this.captureSessionStart();

    process.on('exit', () => {
      void flushTelemetry();
    });
  }

  private getSystemProperties(): Record<string, unknown> {
    return {
      session_id: this.sessionId,
      cli_version: this.version || 'unknown',
      package_manager: this.packageManager,
    };
  }

  private getDurationMs(startTime: [number, number]): number {
    const [seconds, nanoseconds] = process.hrtime(startTime);
    return seconds * 1000 + nanoseconds / 1_000_000;
  }

  private captureSessionStart(): void {
    if (!this.enabled) {
      return;
    }

    captureProductEvent('cli_session_start', this.getSystemProperties());
  }

  getDistinctId(): string {
    if (!this.enabled) {
      return '';
    }
    return getTelemetryDistinctId();
  }

  trackEvent(eventName: TelemetryEventName, properties?: object): void {
    if (!this.enabled) {
      return;
    }

    captureProductEvent(eventName, {
      ...this.getSystemProperties(),
      ...properties,
    });
  }

  trackCommand<Args extends object>(options: {
    command: string;
    args?: CommandArgs<Args>;
    durationMs?: number;
    status?: 'success' | 'error';
    error?: string;
    origin?: CLI_ORIGIN;
  }): void {
    if (!this.enabled) {
      return;
    }

    const commandData: CommandData = {
      command: options.command,
      status: options.status || 'success',
    };

    if (options.args) {
      commandData.args = pickCommandArgs(options.args);
    }

    if (options.durationMs) {
      commandData.durationMs = options.durationMs;
    }

    if (options.error) {
      commandData.error = stripUrlSecrets(options.error);
    }

    captureProductEvent('cli_command', {
      ...this.getSystemProperties(),
      ...commandData,
      origin: options?.origin || 'oss',
    });
  }

  // Helper method to wrap command execution with timing
  async trackCommandExecution<T, Args extends object>({
    command,
    args,
    execution,
    origin,
  }: {
    command: string;
    args: CommandArgs<Args>;
    execution: () => Promise<T>;
    origin?: CLI_ORIGIN;
  }): Promise<T> {
    const startTime = process.hrtime();

    try {
      const result = await execution();
      const durationMs = this.getDurationMs(startTime);
      this.trackCommand({
        command,
        args,
        durationMs,
        status: 'success',
        origin,
      });

      return result;
    } catch (error) {
      const durationMs = this.getDurationMs(startTime);
      this.trackCommand({
        command,
        args,
        durationMs,
        status: 'error',
        error: error instanceof Error ? error.message : String(error),
        origin,
      });

      throw error;
    }
  }

  /**
   * Evaluate a PostHog feature flag. Platform flags can override the CLI's
   * anonymous telemetry id with the authenticated platform identity while
   * retaining organization group context. Fails closed on any error.
   */
  async isFeatureEnabled(
    flag: string,
    options?: { distinctId?: string; groups?: Record<string, string> },
  ): Promise<boolean> {
    if (!this.enabled) return false;
    return isProductFeatureEnabled(flag, options);
  }

  async shutdown(timeoutMs?: number): Promise<void> {
    if (!this.enabled) {
      return;
    }
    await shutdownTelemetry(timeoutMs);
  }
}
