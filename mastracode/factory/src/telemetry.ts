import type { WorkItemSource } from '@internal/factory-contract';
import { PostHog } from 'posthog-node';

import type { FactoryPullRequestMilestone, FactoryTelemetryStorage } from './storage/domains/telemetry.js';
import type { FactoryWebActivity } from './telemetry-types.js';

let client: PostHog | undefined;

export function isFactoryTelemetryOptedIn(): boolean {
  return !['1', 'true', 'yes'].includes(env('MASTRA_TELEMETRY_DISABLED')?.toLowerCase() ?? '');
}

export function isFactoryTelemetryEnabled(providerName: string | undefined): boolean {
  return providerName === 'mastra-studio' && isFactoryTelemetryOptedIn();
}

function env(name: string): string | undefined {
  return process.env[name]?.trim() || undefined;
}

function commonProperties(orgId: string | undefined) {
  const deploymentId = env('MASTRA_DEPLOYMENT_ID');
  return {
    schema_version: 1,
    platform_hosted: Boolean(deploymentId),
    platform_org_id: orgId,
    platform_project_id: env('MASTRA_PROJECT_ID'),
    deployment_id: deploymentId,
    platform_region: env('MASTRA_PLATFORM_REGION'),
  };
}

function capture(event: string, distinctId: string, properties: Record<string, unknown>): void {
  client ??= new PostHog('phc_SBLpZVAB6jmHOct9CABq3PF0Yn5FU3G2FgT4xUr2XrT', {
    host: 'https://us.posthog.com',
    flushAt: 1,
    flushInterval: 0,
    maxQueueSize: 100,
    disableGeoip: true,
  });
  client.capture({ distinctId, event, properties });
}

export type VerifiedPlatformActor = { userId: string; orgId?: string };
export type FactorySessionOrigin = 'web' | 'slack' | 'github' | 'cron' | 'api';

/** Identity is resolved by the server. This never aliases existing CLI or platform profiles. */
export function captureFactoryWebActivity(activity: FactoryWebActivity, actor: VerifiedPlatformActor): void {
  if (!isFactoryTelemetryEnabled('mastra-studio')) return;
  try {
    capture('factory_web_activity', `factory:platform:${actor.userId}`, {
      ...commonProperties(actor.orgId),
      activity: activity.activity,
      page: activity.page,
      platform_user_id: actor.userId,
    });
  } catch {
    // Analytics is best effort and must never interrupt Factory usage.
  }
}

export class FactoryTelemetry {
  constructor(
    private readonly storage: Pick<FactoryTelemetryStorage, 'getInstallId' | 'claimPullRequestLifecycleTelemetry'>,
  ) {}

  async #installScope(): Promise<string> {
    const project = env('MASTRA_PROJECT_ID');
    if (project) return `project:${project}`;
    const deployment = env('MASTRA_DEPLOYMENT_ID');
    if (deployment) return `deployment:${deployment}`;
    return `install:${await this.storage.getInstallId()}`;
  }

  #send(event: string, properties: Record<string, unknown>, actor?: VerifiedPlatformActor): void {
    if (!isFactoryTelemetryOptedIn()) return;
    void Promise.resolve()
      .then(async () => {
        const distinctId = actor ? `factory:platform:${actor.userId}` : `factory:system:${await this.#installScope()}`;
        capture(event, distinctId, {
          ...commonProperties(actor?.orgId ?? env('MASTRA_ORGANIZATION_ID')),
          ...properties,
          $process_person_profile: false,
        });
      })
      .catch(() => {});
  }

  anonymousWebActivity(activity: FactoryWebActivity): void {
    this.#send('factory_web_activity', { activity: activity.activity, page: activity.page });
  }

  sessionStarted(origin: FactorySessionOrigin, actor?: VerifiedPlatformActor): void {
    this.#send('factory_session_started', { origin }, actor);
  }

  cardTransitioned(
    move: { fromStage?: string; toStage: string; fromBoard: string; toBoard: string; actorType: 'human' | 'system' },
    actor?: VerifiedPlatformActor,
  ): void {
    this.#send(
      'factory_card_transitioned',
      {
        ...(move.fromStage === undefined ? {} : { from_stage: move.fromStage }),
        to_stage: move.toStage,
        board_id: move.toBoard,
        ...(move.fromBoard === move.toBoard ? {} : { from_board_id: move.fromBoard }),
        actor_type: move.actorType,
      },
      actor,
    );
  }

  async pullRequestMilestone(
    kind: FactoryPullRequestMilestone,
    repositoryId: number,
    repository: string,
    prNumber: number,
  ): Promise<void> {
    if (!isFactoryTelemetryOptedIn()) return;
    try {
      const scope = await this.#installScope();
      if (!(await this.storage.claimPullRequestLifecycleTelemetry(scope, repositoryId, prNumber, kind))) return;
      capture(`factory_pr_${kind}`, `factory:system:${scope}`, {
        ...commonProperties(env('MASTRA_ORGANIZATION_ID')),
        repository,
        pr_number: prNumber,
        $process_person_profile: false,
      });
    } catch {
      // A claim is best effort and never changes webhook processing.
    }
  }

  workItemCreated(source: WorkItemSource, boardId: string, actor?: VerifiedPlatformActor): void {
    this.#send('factory_work_item_created', { source, board_id: boardId }, actor);
  }
}
