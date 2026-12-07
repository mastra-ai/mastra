export type EnvironmentBuildState = 'pending' | 'building' | 'ready' | 'failed' | 'unknown';

export interface EnvironmentLastBuild {
  buildId: string;
  attemptedAt: string | null;
}

export interface EnvironmentBuild {
  buildId: string;
  status: EnvironmentBuildState;
  templateId?: string;
  startedAt?: string;
  finishedAt?: string;
  error?: string;
  /** The build step that failed, when the provider reports it. */
  failedStep?: string;
  /** One page of log lines, when the read asked for them with `logsOffset`. */
  logs?: string[];
}

export function isEnvironmentBuildActive(build: Pick<EnvironmentBuild, 'status'> | undefined): boolean {
  return build?.status === 'pending' || build?.status === 'building';
}

export const ENVIRONMENT_BUILD_STATUS: Record<
  EnvironmentBuildState,
  { label: string; variant: 'neutral' | 'success' | 'destructive' | 'warning' | 'info' }
> = {
  pending: { label: 'Pending', variant: 'info' },
  building: { label: 'Building', variant: 'info' },
  ready: { label: 'Ready', variant: 'success' },
  failed: { label: 'Failed', variant: 'destructive' },
  unknown: { label: 'Unknown', variant: 'warning' },
};

export function formatEnvironmentBuildTime(iso: string): string {
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? iso : date.toLocaleString();
}

export interface EnvironmentBuildTriggers {
  schedule: {
    enabled: boolean;
    cron: string | null;
    timezone: string | null;
    /** False when the host's storage has no schedules domain; the cron trigger cannot be enabled then. */
    scheduleAvailable: boolean;
  };
  push: { enabled: boolean; debounceMinutes: number };
}

export interface EnvironmentBuildTriggersPatch {
  schedule?: { enabled: boolean; cron?: string; timezone?: string };
  push?: { enabled?: boolean; debounceMinutes?: number };
}
