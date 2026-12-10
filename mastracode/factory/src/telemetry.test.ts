import type { PostHog } from 'posthog-node';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { FactoryTelemetry } from './telemetry.js';

const { capture } = vi.hoisted(() => ({ capture: vi.fn<PostHog['capture']>() }));
vi.mock('posthog-node', () => ({
  PostHog: class {
    capture = capture;
  },
}));

const getInstallId = vi.fn<() => Promise<string>>();
const telemetry = new FactoryTelemetry({ getInstallId, claimPullRequestLifecycleTelemetry: async () => true });

beforeEach(() => {
  capture.mockReset();
  getInstallId.mockReset().mockResolvedValue('instance');
  for (const name of [
    'MASTRA_TELEMETRY_DISABLED',
    'MASTRA_DEPLOYMENT_ID',
    'MASTRA_PROJECT_ID',
    'MASTRA_ORGANIZATION_ID',
    'MASTRA_PLATFORM_REGION',
  ]) {
    vi.stubEnv(name, '');
  }
});

afterEach(() => vi.unstubAllEnvs());

it('attributes a verified web session to the Platform person without sending a redundant user property', async () => {
  vi.stubEnv('MASTRA_ORGANIZATION_ID', 'deployment-org');
  vi.stubEnv('MASTRA_PROJECT_ID', 'project');
  vi.stubEnv('MASTRA_DEPLOYMENT_ID', 'deployment');
  vi.stubEnv('MASTRA_PLATFORM_REGION', 'region');
  telemetry.sessionStarted('web', { userId: 'verified', orgId: 'actor-org' });
  await vi.waitFor(() =>
    expect(capture).toHaveBeenCalledExactlyOnceWith({
      event: 'factory_session_started',
      distinctId: 'factory:platform:verified',
      properties: {
        schema_version: 1,
        platform_hosted: true,
        platform_org_id: 'actor-org',
        platform_project_id: 'project',
        deployment_id: 'deployment',
        platform_region: 'region',
        origin: 'web',
        $process_person_profile: false,
      },
    }),
  );
  expect(getInstallId).not.toHaveBeenCalled();
});

it('sends an anonymous cross-board move with only the approved dimensions', async () => {
  vi.stubEnv('MASTRA_ORGANIZATION_ID', ' org ');
  vi.stubEnv('MASTRA_PROJECT_ID', 'project');
  vi.stubEnv('MASTRA_DEPLOYMENT_ID', 'deployment');
  telemetry.cardTransitioned({
    fromStage: 'review',
    toStage: 'review',
    fromBoard: 'a',
    toBoard: 'b',
    actorType: 'human',
  });
  await vi.waitFor(() =>
    expect(capture).toHaveBeenCalledExactlyOnceWith({
      event: 'factory_card_transitioned',
      distinctId: 'factory:system:project:project',
      properties: {
        schema_version: 1,
        platform_hosted: true,
        platform_org_id: 'org',
        platform_project_id: 'project',
        deployment_id: 'deployment',
        platform_region: undefined,
        from_stage: 'review',
        to_stage: 'review',
        from_board_id: 'a',
        board_id: 'b',
        actor_type: 'human',
        $process_person_profile: false,
      },
    }),
  );
});

it('tracks self-hosted filing and browser activity with one installation identity and no user identity', async () => {
  telemetry.workItemCreated('github-issue', 'work');
  telemetry.anonymousWebActivity({ activity: 'page_view', page: 'work' });
  const context = {
    schema_version: 1,
    platform_hosted: false,
    platform_org_id: undefined,
    platform_project_id: undefined,
    deployment_id: undefined,
    platform_region: undefined,
    $process_person_profile: false,
  };
  await vi.waitFor(() =>
    expect(capture.mock.calls.map(([sample]) => sample)).toEqual([
      {
        event: 'factory_work_item_created',
        distinctId: 'factory:system:install:instance',
        properties: { ...context, source: 'github-issue', board_id: 'work' },
      },
      {
        event: 'factory_web_activity',
        distinctId: 'factory:system:install:instance',
        properties: { ...context, activity: 'page_view', page: 'work' },
      },
    ]),
  );
});

it.each(['slack', 'github', 'cron', 'api'] as const)(
  'records the %s origin under a deployment when no project is set',
  async origin => {
    vi.stubEnv('MASTRA_DEPLOYMENT_ID', 'deployment');
    telemetry.sessionStarted(origin);
    await vi.waitFor(() =>
      expect(capture).toHaveBeenCalledWith(
        expect.objectContaining({
          distinctId: 'factory:system:deployment:deployment',
          properties: expect.objectContaining({ origin }),
        }),
      ),
    );
    expect(getInstallId).not.toHaveBeenCalled();
  },
);

it.each(['1', ' true ', 'YES'])('does not touch storage or send when disabled with %s', async value => {
  vi.stubEnv('MASTRA_TELEMETRY_DISABLED', value);
  telemetry.sessionStarted('api');
  await new Promise(resolve => setImmediate(resolve));
  expect(getInstallId).not.toHaveBeenCalled();
  expect(capture).not.toHaveBeenCalled();
});

it('drops storage and SDK failures without blocking later samples', async () => {
  getInstallId.mockRejectedValueOnce(new Error('storage unavailable'));
  capture.mockImplementationOnce(() => {
    throw new Error('SDK unavailable');
  });
  telemetry.sessionStarted('api');
  await new Promise(resolve => setImmediate(resolve));
  expect(capture).not.toHaveBeenCalled();
  telemetry.sessionStarted('api');
  telemetry.sessionStarted('slack');
  await vi.waitFor(() => expect(capture).toHaveBeenCalledTimes(2));
});
