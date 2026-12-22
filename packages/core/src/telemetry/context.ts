import { z } from 'zod/v4';
import { getTelemetryDistinctId } from './identity';
import { hashTelemetryValue } from './posthog';

export interface ServerTelemetryContext {
  projectId: string;
  projectId2: string | undefined;
  distinctId: string;
  command: string;
  nodeEnv: string;
}

const platformProjectIdSchema = z.uuid();

export function getServerTelemetryContext(): ServerTelemetryContext {
  const platformProjectId = platformProjectIdSchema.safeParse(process.env.MASTRA_PROJECT_ID?.trim());
  return {
    projectId: hashTelemetryValue(process.env.MASTRA_PROJECT_ROOT || process.cwd()).slice(0, 16),
    distinctId: getTelemetryDistinctId(),
    command: process.env.MASTRA_TELEMETRY_COMMAND || 'server',
    nodeEnv: process.env.NODE_ENV || 'development',
    projectId2: platformProjectId.success ? `mp_${platformProjectId.data}` : undefined,
  };
}
