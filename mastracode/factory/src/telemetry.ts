import { captureProductEvent } from '@mastra/core/telemetry';

import type { FactoryWebActivity } from './telemetry-types.js';

function env(name: string): string | undefined {
  return process.env[name]?.trim() || undefined;
}

/** Identity is resolved by the shared core client. This never aliases existing CLI or platform profiles. */
export function captureFactoryWebActivity(activity: FactoryWebActivity, actor: { orgId?: string }): void {
  const deploymentId = env('MASTRA_DEPLOYMENT_ID');
  const region = env('MASTRA_PLATFORM_REGION');
  captureProductEvent(
    'factory_web_activity',
    {
      schema_version: 1,
      activity: activity.activity,
      page: activity.page,
      ...(deploymentId ? { deployment_id: deploymentId } : {}),
      ...(region ? { platform_region: region } : {}),
    },
    { orgId: actor.orgId },
  );
}
