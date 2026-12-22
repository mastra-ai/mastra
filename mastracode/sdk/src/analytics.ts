import { captureProductEvent, isTelemetryEnabled, shutdownTelemetry } from '@mastra/core/telemetry';

const MASTRA_SOURCE = 'mastracode';

export type MastraCodeAnalyticsEvent =
  | 'mastracode_session_started'
  | 'mastracode_prompt_submitted'
  | 'mastracode_thread_changed'
  | 'mastracode_model_changed'
  | 'mastracode_command_used'
  | 'mastracode_interactive_prompt_shown';

export interface MastraCodeAnalytics {
  capture(event: MastraCodeAnalyticsEvent, properties?: Record<string, unknown>): void;
  trackCommand(command: string, properties?: Record<string, unknown>): void;
  trackInteractivePrompt(promptType: string, properties?: Record<string, unknown>): void;
  shutdown(): Promise<void>;
  isEnabled(): boolean;
}

interface MastraCodeAnalyticsOptions {
  version: string;
}

class NoopMastraCodeAnalytics implements MastraCodeAnalytics {
  capture(): void {}
  trackCommand(): void {}
  trackInteractivePrompt(): void {}
  async shutdown(): Promise<void> {}
  isEnabled(): boolean {
    return false;
  }
}

class CoreMastraCodeAnalytics implements MastraCodeAnalytics {
  private readonly sessionId = globalThis.crypto.randomUUID();
  private readonly version: string;

  constructor({ version }: MastraCodeAnalyticsOptions) {
    this.version = version;
  }

  capture(event: MastraCodeAnalyticsEvent, properties?: Record<string, unknown>): void {
    captureProductEvent(event, {
      mastraSource: MASTRA_SOURCE,
      sessionId: this.sessionId,
      version: this.version,
      ...properties,
    });
  }

  trackCommand(command: string, properties?: Record<string, unknown>): void {
    this.capture('mastracode_command_used', { command, ...properties });
  }

  trackInteractivePrompt(promptType: string, properties?: Record<string, unknown>): void {
    this.capture('mastracode_interactive_prompt_shown', { promptType, ...properties });
  }

  async shutdown(): Promise<void> {
    await shutdownTelemetry();
  }

  isEnabled(): boolean {
    return true;
  }
}

export function createMastraCodeAnalytics(options: MastraCodeAnalyticsOptions): MastraCodeAnalytics {
  if (!isTelemetryEnabled()) {
    return new NoopMastraCodeAnalytics();
  }

  return new CoreMastraCodeAnalytics(options);
}
