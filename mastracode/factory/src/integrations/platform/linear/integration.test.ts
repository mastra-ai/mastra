import { EventEmitterPubSub } from '@mastra/core/events';
import { RequestContext } from '@mastra/core/request-context';
import type { MastraWorker, WorkerDeps } from '@mastra/core/worker';
import { Hono } from 'hono';
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { createBoardRegistry } from '../../../boards/index.js';
import { FactoryDecisionDispatcher } from '../../../rules/dispatcher.js';
import { FactoryTransitionService } from '../../../rules/transition-service.js';
import { createStateSigner } from '../../../state-signing.js';
import { createFactoryStorageForTests } from '../../../storage/test-utils.js';

import type { IntegrationContext } from '../../base.js';
import { DEFAULT_ISSUE_RECONCILE_INTERVAL_MS } from '../../issue-reconcile-worker.js';
import { EXTERNAL_SOURCE_MISSING_KEY } from '../../issue-reconciler.js';
import { defaultLinearRules } from '../../linear/default-rules.js';
import type { LinearEventRules } from '../../linear/default-rules.js';
import { attachLinearIssueReconciler } from '../../linear/issue-reconciler.js';
import { buildPlatformConnectRoutes } from '../connect/routes.js';
import { createPlatformStorageForTests, mountApiRoutes } from '../test-utils.js';
import { PlatformLinearIntake } from './intake.js';
import { encodeSourceId, encodeTeamSourceId, PlatformLinearIntegration } from './integration.js';
import type { PlatformLinearIntegrationConfig } from './integration.js';
import { linearComment, linearIssue, linearWorkspace, startFakeLinear } from './test-utils.js';
import type { FakeLinear } from './test-utils.js';

const project1SourceId = encodeSourceId('workspace-1', 'project-1');
const project2SourceId = encodeSourceId('workspace-2', 'project-2');
const team1SourceId = encodeTeamSourceId('workspace-1', 'team-1');
const oauth = { type: 'oauth' as const, accessToken: 'unused-provider-token' };

function fakeAuth(tenant: { orgId?: string; userId: string } | undefined = { orgId: 'org-1', userId: 'user-1' }) {
  return {
    enabled: () => true,
    ensureUser: vi.fn(async () => ({ workosId: tenant?.userId ?? 'user-1', organizationId: tenant?.orgId })),
    tenant: () => tenant,
    isOrganizationAdmin: vi.fn(async () => true),
  };
}

/** A Linear GraphQL reply the fake proxy passes through, as Linear would answer. */
function graphql(data: unknown) {
  return { status: 200, body: { data } };
}

function issuePage(
  issues: ReturnType<typeof linearIssue>[],
  pageInfo: { hasNextPage: boolean; endCursor: string | null },
) {
  return graphql({ issues: { nodes: issues.map(issue => ({ ...issue, labels: { nodes: issue.labels } })), pageInfo } });
}

let fake: FakeLinear;

beforeEach(async () => {
  fake = await startFakeLinear();
});

afterEach(() => {
  vi.unstubAllEnvs();
});

function createIntegration(config: PlatformLinearIntegrationConfig = {}): PlatformLinearIntegration {
  return new PlatformLinearIntegration({ connect: fake.platform.connect(), ...config });
}

async function setup(
  options: {
    config?: PlatformLinearIntegrationConfig;
    auth?: ReturnType<typeof fakeAuth>;
    rules?: Partial<LinearEventRules>;
  } = {},
  given?: Awaited<ReturnType<typeof createPlatformStorageForTests>>,
) {
  const seed = given ?? (await createPlatformStorageForTests());
  const integration = createIntegration(options.config);
  // Integrations always run their built-in handlers; a test swaps one in to record what reaches it.
  if (options.rules) {
    Object.defineProperty(integration, 'rules', { value: Object.freeze({ ...defaultLinearRules, ...options.rules }) });
  }
  const auth = options.auth ?? fakeAuth();
  const sourceControl = seed.sourceControl.forIntegration('linear');
  const runtime = { configVersion: 'v1', workItems: seed.workItems, boards: createBoardRegistry() };
  const ctx = {
    auth,
    baseUrl: 'https://factory.example',
    stateSigner: createStateSigner('test-secret'),
    storage: {
      generic: seed.integrations.forIntegration('linear'),
      sourceControl,
      sourceControls: [sourceControl],
      projects: seed.projects,
      intake: seed.intake,
    },
    runtime,
  } as unknown as IntegrationContext;
  integration.initialize({ projects: seed.projects, auth });
  const app = new Hono();
  mountApiRoutes(app, integration.routes(ctx));
  return { seed, integration, ctx, app, auth, runtime };
}

function workerDeps(pubsub = new EventEmitterPubSub()): WorkerDeps {
  const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  return { pubsub, storage: {}, logger } as unknown as WorkerDeps;
}

/** Starts only the migration worker, as the Factory starts every integration worker at boot. */
async function startMigrationWorker(
  integration: PlatformLinearIntegration,
  ctx: IntegrationContext,
  pubsub?: EventEmitterPubSub,
): Promise<MastraWorker> {
  const worker = integration
    .workers(ctx)
    .find(candidate => candidate.name === 'linear-connect-migration-issue-reconcile');
  if (!worker) throw new Error('No Linear migration worker');
  await worker.init(workerDeps(pubsub));
  await worker.start();
  onTestFinished(async () => {
    await worker.stop();
    integration.migration.stop();
  });
  return worker;
}

/** Requests outside the Connect `/v2` API: any would be a legacy fallback. */
const nonConnectRequests = () => fake.platform.requests.filter(request => !request.path.startsWith('/v2/'));

describe('PlatformLinearIntegration', () => {
  describe('workspace status', () => {
    it.each([true, false])(
      'lists workspaces that need a fresh connect by name (healthy workspace present: %s)',
      async healthy => {
        if (healthy) fake.connect(linearWorkspace());
        const old = fake.connect(linearWorkspace('old', { name: 'Mastra' }));
        const { app, integration } = await setup();
        // Identified while it worked, then revoked.
        await integration.listWorkspaces();
        fake.setStatus(old, 'needs_reauth');
        integration.invalidateConnections();

        const response = await app.request('/web/linear/status');
        expect(response.status).toBe(200);
        await expect(response.json()).resolves.toMatchObject({
          mode: 'platform',
          connected: healthy,
          workspaces: expect.arrayContaining([{ id: 'old', name: 'Mastra', urlKey: null, connected: false }]),
          requiresReconnect: [
            { connectionId: old, accountLabel: 'Mastra', linearWorkspaceId: 'old', reconnectable: true },
          ],
        });
      },
    );

    it('connects and reconnects workspaces through project-scoped Connect sessions', async () => {
      const connectionId = fake.connect(linearWorkspace());
      const { integration, auth } = await setup();
      const app = new Hono();
      mountApiRoutes(app, buildPlatformConnectRoutes({ auth, providers: integration.platformConnectProviders() }));

      const session = await app.request('/web/integrations/platform/linear/connect-session', { method: 'POST' });
      expect(session.status).toBe(201);
      expect(
        fake.platform.count('POST', `/v2/projects/${fake.platform.projectId}/integrations/linear/connect-sessions`),
      ).toBe(1);
      const reconnect = await app.request(
        `/web/integrations/platform/linear/connections/${connectionId}/reconnect-session`,
        { method: 'POST' },
      );
      expect(reconnect.status).toBe(201);
      expect(fake.platform.count('POST', `/v2/connections/${connectionId}/reconnect-session`)).toBe(1);
      // Linear links only through migration and project-scoped sessions, never by linking org connections.
      const link = await app.request('/web/integrations/platform/linear/link-connections', { method: 'POST' });
      expect(link.status).toBe(404);
      await expect(link.json()).resolves.toEqual({ error: 'linking_not_supported' });
      expect(integration.diagnostics()).not.toHaveProperty('needsLinking');
    });

    it.each(['projects', 'issues'])(
      'keeps healthy workspace intake working when another workspace fails to load %s',
      async failedResource => {
        fake.connect(linearWorkspace());
        fake.connect(
          linearWorkspace('workspace-2', {
            name: 'Unavailable workspace',
            projects: [{ id: 'project-2', name: 'Platform', state: 'started', teams: [] }],
          }),
        );
        if (failedResource === 'projects') fake.override('workspace-2', 'Projects', () => ({ status: 503 }));
        fake.override('workspace-2', 'Intake', () => ({ status: 503 }));
        const { app, integration } = await setup();

        const response = await app.request('/web/linear/projects');
        expect(response.status).toBe(200);
        await expect(response.json()).resolves.toMatchObject({
          projects: expect.arrayContaining([
            {
              id: project1SourceId,
              name: 'Platform',
              state: 'started',
              teams: [{ id: 'team-1', key: 'ENG', name: 'Engineering' }],
              workspaceId: 'workspace-1',
            },
          ]),
          workspaceErrors:
            failedResource === 'projects' ? [{ workspaceId: 'workspace-2', name: 'Unavailable workspace' }] : [],
        });
        const intake = await integration.intake.listIssues({
          connection: oauth,
          sourceIds: [project1SourceId, project2SourceId],
        });
        expect(intake.issues.map(item => item.identifier)).toEqual(['ENG-42']);
      },
    );

    it('reports a failed listing when no workspace could be read', async () => {
      fake.connect(linearWorkspace());
      fake.override('workspace-1', 'Projects', () => ({ status: 503 }));
      const { app } = await setup();
      const response = await app.request('/web/linear/projects');
      expect(response.status).toBe(502);
      await expect(response.json()).resolves.toMatchObject({ error: 'linear_fetch_failed' });
    });

    it.each([
      { failing: 'its first page', pages: [null, null, 'p3-2'] },
      { failing: 'a later page', pages: [null, 'p3-2', 'p3-2'] },
    ])('lists a source again from where it was when $failing failed', async ({ failing, pages }) => {
      const workspace = linearWorkspace();
      workspace.projects.push({ ...workspace.projects[0]!, id: 'project-3' });
      fake.connect(workspace);
      const project3Pages: Array<string | null> = [];
      fake.override('workspace-1', 'Intake', variables => {
        const after = (variables.after as string | null | undefined) ?? null;
        if (!(variables.projectIds as string[]).includes('project-3')) {
          // project-1 pages on so the listing goes on.
          return issuePage(after ? [] : [linearIssue()], {
            hasNextPage: after !== 'p1-3',
            endCursor: after ? 'p1-3' : 'p1-2',
          });
        }
        project3Pages.push(after);
        const call = project3Pages.length;
        if ((failing === 'its first page' && call === 1) || (failing === 'a later page' && call === 2)) {
          return { status: 503 };
        }
        return after
          ? issuePage([linearIssue({ id: 'issue-3', identifier: 'ENG-43', project: { id: 'project-3' } })], {
              hasNextPage: false,
              endCursor: null,
            })
          : issuePage([], { hasNextPage: true, endCursor: 'p3-2' });
      });
      const { integration } = await setup();
      const sourceIds = [project1SourceId, encodeSourceId('workspace-1', 'project-3')];

      const seen: string[] = [];
      let cursor: string | undefined;
      for (let page = 0; page < 3; page += 1) {
        const result = await integration.intake.listIssues({ connection: oauth, sourceIds, cursor });
        seen.push(...result.issues.map(item => item.identifier));
        cursor = result.nextCursor ?? undefined;
      }

      expect(project3Pages).toEqual(pages);
      expect(seen).toContain('ENG-43');
    });

    it('fails the listing with a connect prompt when the project has no Linear connection', async () => {
      await expect(createIntegration().intake.listSources({ orgId: 'org-1', userId: 'user-1' })).rejects.toThrow(
        'Connect a Linear account to this project to use Linear intake.',
      );
    });

    it('lists one kind of source when the other kind fails, and fails only when both do', async () => {
      fake.connect(linearWorkspace());
      fake.override('workspace-1', 'Teams', () => ({ status: 503 }));
      const integration = createIntegration();
      await expect(integration.intake.listSources({ orgId: 'org-1', userId: 'user-1' })).resolves.toEqual([
        expect.objectContaining({ id: project1SourceId, type: 'project' }),
      ]);

      fake.overrides.delete('workspace-1:Teams');
      fake.override('workspace-1', 'Projects', () => ({ status: 503 }));
      await expect(integration.intake.listSources({ orgId: 'org-1', userId: 'user-1' })).resolves.toEqual([
        expect.objectContaining({ id: team1SourceId, type: 'team' }),
      ]);

      fake.override('workspace-1', 'Teams', () => ({ status: 503 }));
      await expect(integration.intake.listSources({ orgId: 'org-1', userId: 'user-1' })).rejects.toMatchObject({
        status: 503,
      });
    });

    it("fails the listing instead of returning nothing when the selected source's workspace didn't answer", async () => {
      fake.connect(linearWorkspace());
      fake.connect(
        linearWorkspace('workspace-2', { projects: [{ id: 'project-2', name: 'Ops', state: 'started', teams: [] }] }),
      );
      fake.override('workspace-2', 'Viewer', () => ({ status: 503 }));
      const integration = createIntegration();

      await expect(integration.intake.listIssues({ connection: oauth, sourceIds: [project2SourceId] })).rejects.toThrow(
        "didn't answer",
      );
      // A selected source that can be read is still listed.
      await expect(
        integration.intake.listIssues({ connection: oauth, sourceIds: [project1SourceId, project2SourceId] }),
      ).resolves.toMatchObject({ issues: [expect.objectContaining({ identifier: 'ENG-42' })] });

      fake.overrides.delete('workspace-2:Viewer');
      await expect(
        integration.intake.listIssues({ connection: oauth, sourceIds: [project2SourceId] }),
      ).resolves.toMatchObject({ issues: [] });
    });

    it("fails the listing when the selected source's workspace could not list its projects", async () => {
      fake.connect(linearWorkspace());
      fake.connect(
        linearWorkspace('workspace-2', { projects: [{ id: 'project-2', name: 'Ops', state: 'started', teams: [] }] }),
      );
      fake.override('workspace-2', 'Projects', () => ({ status: 503 }));
      const integration = createIntegration();

      await expect(
        integration.intake.listIssues({ connection: oauth, sourceIds: [project1SourceId, project2SourceId] }),
      ).resolves.toMatchObject({ issues: [expect.objectContaining({ identifier: 'ENG-42' })] });
      // workspace-1 lists, but its selected project is gone; workspace-2's could not be checked.
      const goneSourceId = encodeSourceId('workspace-1', 'project-gone');
      await expect(
        integration.intake.listIssues({ connection: oauth, sourceIds: [goneSourceId, project2SourceId] }),
      ).rejects.toThrow('could not be listed');
      fake.overrides.delete('workspace-2:Projects');
      await expect(
        integration.intake.listIssues({ connection: oauth, sourceIds: [goneSourceId] }),
      ).resolves.toMatchObject({ issues: [] });
    });

    it('fails a later issue page instead of ending the list when every remaining source fails', async () => {
      const project3Issue = linearIssue({ id: 'issue-3', identifier: 'ENG-43', project: { id: 'project-3' } });
      const workspace = linearWorkspace();
      workspace.projects.push({ ...workspace.projects[0]!, id: 'project-3' });
      fake.connect(workspace);
      fake.override('workspace-1', 'Intake', variables => {
        if (variables.after) return { status: 503 };
        const projectIds = variables.projectIds as string[];
        return projectIds.includes('project-3')
          ? issuePage([project3Issue], { hasNextPage: true, endCursor: 'page-2' })
          : undefined;
      });
      const { integration } = await setup();
      const sourceIds = [project1SourceId, encodeSourceId('workspace-1', 'project-3')];
      const first = await integration.intake.listIssues({ connection: oauth, sourceIds });
      expect(first.issues.map(item => item.identifier).sort()).toEqual(['ENG-42', 'ENG-43']);
      expect(first.nextCursor).toEqual(expect.any(String));
      await expect(
        integration.intake.listIssues({ connection: oauth, sourceIds, cursor: first.nextCursor ?? undefined }),
      ).rejects.toMatchObject({ status: 503 });
    });
  });

  describe('when issues belong to a Linear project', () => {
    it.each([project1SourceId, team1SourceId])(
      'lists the same project identity as the picker for source %s',
      async selectedSourceId => {
        fake.connect(linearWorkspace());
        const integration = createIntegration();
        const projects = await integration.listProjects();
        const result = await integration.intake.listIssues({ connection: oauth, sourceIds: [selectedSourceId] });
        expect(result.issues).toEqual([
          expect.objectContaining({ sourceId: selectedSourceId, projectId: projects[0]!.id }),
        ]);
      },
    );

    it('preserves the project identity during detail reads used to reconcile stored cards', async () => {
      fake.connect(linearWorkspace());
      await expect(
        createIntegration().intake.getIssue({ connection: oauth, sourceId: team1SourceId, issueId: 'issue-1' }),
      ).resolves.toMatchObject({ projectId: project1SourceId });
    });

    it.each(['workspace-1', 'workspace-2'])('scopes detail project identity to %s', async workspaceId => {
      fake.connect(linearWorkspace());
      fake.connect(linearWorkspace('workspace-2'));
      await expect(
        createIntegration().intake.getIssue({
          connection: oauth,
          sourceId: encodeTeamSourceId(workspaceId, 'team-1'),
          issueId: 'issue-1',
        }),
      ).resolves.toMatchObject({ projectId: encodeSourceId(workspaceId, 'project-1') });
    });

    it('preserves the project identity when a state update is already satisfied', async () => {
      fake.connect(linearWorkspace());
      await expect(
        createIntegration().intake.updateIssue({
          connection: oauth,
          sourceId: project1SourceId,
          issueId: 'issue-1',
          state: { kind: 'byName', name: 'Todo' },
        }),
      ).resolves.toMatchObject({ projectId: project1SourceId });
    });
  });

  describe('when an issue has no Linear project', () => {
    it('represents the missing project explicitly during reconciliation', async () => {
      fake.connect(linearWorkspace('workspace-1', { issues: [linearIssue({ project: null })] }));
      await expect(
        createIntegration().intake.getIssue({ connection: oauth, sourceId: team1SourceId, issueId: 'issue-1' }),
      ).resolves.toMatchObject({ projectId: null });
    });
  });

  describe('when stored Linear cards are reconciled', () => {
    it.each([
      { name: 'backfills older cards', metadata: {}, project: { id: 'project-1' }, expected: project1SourceId },
      {
        name: 'clears removed membership',
        metadata: { linearProjectId: project1SourceId },
        project: null,
        expected: null,
      },
      {
        name: 'updates moved membership',
        metadata: { linearProjectId: project1SourceId },
        project: { id: 'project-2' },
        expected: encodeSourceId('workspace-1', 'project-2'),
      },
    ])(
      '$name so filtering does not depend on the current intake page',
      async ({ metadata, project: linearProject, expected }) => {
        const issue = linearIssue({ project: linearProject });
        fake.connect(linearWorkspace('workspace-1', { issues: [issue] }));
        const seed = await createPlatformStorageForTests();
        const project = await seed.projects.create({ orgId: 'org-1', userId: 'user-1', input: { name: 'Factory' } });
        const { item } = await seed.workItems.upsert({
          orgId: project.orgId,
          userId: project.createdBy,
          factoryProjectId: project.id,
          input: {
            externalSource: { integrationId: 'linear', type: 'issue', externalId: 'linear:ENG-42', url: issue.url },
            title: issue.title,
            stages: ['planning'],
            sessions: {},
            metadata: { ...metadata, linearIssueId: issue.id },
          },
        });
        const reconcile = attachLinearIssueReconciler(createIntegration(), {
          storage: { projects: seed.projects, intake: seed.intake },
          runtime: { configVersion: 'v1', workItems: seed.workItems, boards: createBoardRegistry() },
        });
        await expect(reconcile?.()).resolves.toMatchObject({ checked: 1, updated: 1, failed: 0 });
        await expect(seed.workItems.get({ orgId: project.orgId, id: item.id })).resolves.toMatchObject({
          workItem: expect.objectContaining({ metadata: expect.objectContaining({ linearProjectId: expected }) }),
        });
        await expect(reconcile?.()).resolves.toMatchObject({ checked: 1, updated: 0, failed: 0 });
      },
    );
  });

  describe('when a Linear issue is new to Factory', () => {
    async function firstSight() {
      fake.connect(linearWorkspace());
      const env = await setup();
      const factoryProject = await env.seed.projects.create({
        orgId: 'org-1',
        userId: 'user-1',
        input: { name: 'Factory' },
      });
      await env.seed.intake.saveConfig({
        orgId: 'org-1',
        config: { linear: { enabled: true, sourceIds: [project1SourceId] } },
      });
      await env.seed.intake.setBinding({
        orgId: 'org-1',
        integrationId: 'linear',
        sourceId: project1SourceId,
        factoryProjectId: factoryProject.id,
      });
      const filed = async () =>
        (await env.seed.workItems.listDeferredDecisions('org-1', factoryProject.id)).map(
          record => (record.decision as { sourceKey?: string }).sourceKey,
        );
      return { ...env, factoryProject, filed };
    }

    it('files it from the reconcile sweep with no board open', async () => {
      const { seed, integration, runtime, filed } = await firstSight();
      const reconcile = attachLinearIssueReconciler(integration, {
        storage: { projects: seed.projects, intake: seed.intake },
        runtime,
      });
      await expect(reconcile?.()).resolves.toMatchObject({ observed: 1, failed: 0 });
      expect(await filed()).toEqual(['linear:ENG-42']);
    });
  });

  describe('migration to Mastra Connect', () => {
    it('migrates legacy workspaces at boot and serves them through Connect at once, with the same source ids', async () => {
      fake.addLegacy(linearWorkspace());
      const { app, integration, ctx } = await setup();
      const reconcile = vi.spyOn(integration, 'requestReconcile');

      // Before migration: no fallback, the status says why.
      await expect((await app.request('/web/linear/status')).json()).resolves.toMatchObject({
        connected: false,
        reason: 'migration_required',
        migration: { required: true, pending: ['workspace-1'] },
      });

      await startMigrationWorker(integration, ctx);
      await vi.waitFor(() => expect(integration.migration.state.lastRunAt).not.toBeNull());
      expect(fake.migrateRequests).toEqual([{ linearWorkspaceIds: ['workspace-1'] }]);
      expect(reconcile).toHaveBeenCalledOnce();

      // The listing cached before migration was dropped, so the migrated connection serves reads now.
      await expect((await app.request('/web/linear/status')).json()).resolves.toMatchObject({
        connected: true,
        reason: 'ready',
        migration: { required: false, pending: [] },
      });
      // Cards stored under legacy source ids keep resolving: the workspace id is Linear's organization id.
      await expect(
        integration.intake.listIssues({ connection: oauth, sourceIds: [project1SourceId] }),
      ).resolves.toMatchObject({ issues: [expect.objectContaining({ id: 'issue-1', sourceId: project1SourceId })] });
      expect(fake.ops().every(op => op.connectionId === 'conn-migrated-workspace-1')).toBe(true);
      expect(nonConnectRequests()).toEqual([]);
    });

    it('migrates on one replica at a time', async () => {
      fake.addLegacy(linearWorkspace());
      let release: () => void = () => {};
      fake.migrateGate = new Promise(resolve => (release = resolve));
      const first = await setup();
      const second = await setup();
      const pubsub = new EventEmitterPubSub();
      const leases: boolean[] = [];
      const acquire = pubsub.acquireLease.bind(pubsub);
      vi.spyOn(pubsub, 'acquireLease').mockImplementation(async (...args) => {
        const lease = await acquire(...args);
        leases.push(lease.acquired);
        return lease;
      });
      await Promise.all([
        startMigrationWorker(first.integration, first.ctx, pubsub),
        startMigrationWorker(second.integration, second.ctx, pubsub),
      ]);

      // One replica's migrate request is held open while the other decides on the lease.
      await vi.waitFor(() => expect(leases).toHaveLength(2));
      expect(leases.sort()).toEqual([false, true]);
      expect(fake.platform.count('POST', '/v2/integrations/linear/migrate')).toBe(1);

      release();
      await vi.waitFor(() =>
        expect(
          first.integration.migration.state.lastRunAt ?? second.integration.migration.state.lastRunAt,
        ).not.toBeNull(),
      );
      expect(fake.platform.count('POST', '/v2/integrations/linear/migrate')).toBe(1);
    });

    it('never migrates from read paths', async () => {
      fake.connect(linearWorkspace());
      fake.addLegacy(linearWorkspace('workspace-2', { name: 'Legacy' }));
      const { app, integration } = await setup();
      await integration.listWorkspaces();
      await app.request('/web/linear/status');
      await app.request('/web/linear/projects');
      await integration.intake.listIssues({ connection: oauth, sourceIds: [project1SourceId] });
      expect(fake.platform.count('POST', '/v2/integrations/linear/migrate')).toBe(0);
      expect(integration.diagnostics()).toMatchObject({ migration: { required: true, pending: ['workspace-2'] } });
    });

    it('skips a legacy workspace a linked Connect connection already serves', async () => {
      fake.connect(linearWorkspace());
      fake.addLegacy(linearWorkspace());
      fake.addLegacy(linearWorkspace('workspace-2', { name: 'Legacy' }));
      const { integration } = await setup();
      await expect(integration.migration.run('schedule')).resolves.toMatchObject({ requested: ['workspace-2'] });
      expect(fake.migrateRequests).toEqual([{ linearWorkspaceIds: ['workspace-2'] }]);
    });

    it('reports workspaces the platform skipped', async () => {
      fake.addLegacy(linearWorkspace());
      fake.nextMigrateReplies.push({
        status: 200,
        body: { connections: [], skipped: [{ linearWorkspaceId: 'workspace-1', reason: 'disconnected' }] },
      });
      const { integration } = await setup();
      await integration.migration.run('schedule');
      expect(integration.diagnostics()).toMatchObject({
        migration: {
          required: true,
          pending: ['workspace-1'],
          skipped: [{ linearWorkspaceId: 'workspace-1', reason: 'disconnected' }],
        },
      });
    });

    it('leaves Linear not connected when migration fails, retries with backoff, and never falls back', async () => {
      fake.addLegacy(linearWorkspace());
      fake.nextMigrateReplies.push({ status: 500, body: { title: 'boom' } });
      const { app, integration } = await setup();
      onTestFinished(() => integration.migration.stop());
      const timers = vi.spyOn(globalThis, 'setTimeout');
      const retry = vi.fn();

      const sweep = integration.migration.sweep(retry);
      await expect(sweep()).resolves.toMatchObject({ failed: 1 });
      const scheduled = timers.mock.calls.find(([, delay]) => delay === 60_000);
      expect(scheduled).toBeDefined();
      await expect((await app.request('/web/linear/status')).json()).resolves.toMatchObject({
        connected: false,
        reason: 'migration_required',
        migration: { required: true, lastError: { message: expect.any(String) } },
      });
      // An unreachable workspace must not read as a deleted issue: that would close the card.
      await expect(
        integration.intake.getIssue({ connection: oauth, sourceId: project1SourceId, issueId: 'issue-1' }),
      ).rejects.toMatchObject({ status: 401 });
      expect(nonConnectRequests()).toEqual([]);

      // The scheduled retry asks for another sweep, which succeeds and clears the error.
      (scheduled![0] as () => void)();
      expect(retry).toHaveBeenCalledOnce();
      await expect(sweep()).resolves.toMatchObject({ failed: 0, updated: 1 });
      expect(integration.migration.state).toMatchObject({ required: false, lastError: null });
    });

    it('serves the workspaces that moved while retrying, with backoff, the ones the platform could not migrate', async () => {
      fake.addLegacy(linearWorkspace());
      fake.addLegacy(linearWorkspace('workspace-2', { name: 'Beta', urlKey: 'beta' }));
      fake.failingMigrations.add('workspace-2');
      const { integration } = await setup();
      onTestFinished(() => integration.migration.stop());
      const timers = vi.spyOn(globalThis, 'setTimeout');
      const retry = vi.fn();

      const sweep = integration.migration.sweep(retry);
      await expect(sweep()).resolves.toMatchObject({ failed: 1 });
      const scheduled = timers.mock.calls.find(([, delay]) => delay === 60_000);
      expect(scheduled).toBeDefined();
      expect(integration.migration.state).toMatchObject({
        required: true,
        pending: ['workspace-2'],
        lastError: { message: expect.stringContaining('workspace-2') },
      });
      await expect(
        integration.intake.getIssue({ connection: oauth, sourceId: project1SourceId, issueId: 'issue-1' }),
      ).resolves.toMatchObject({ id: 'issue-1' });

      fake.failingMigrations.delete('workspace-2');
      (scheduled![0] as () => void)();
      expect(retry).toHaveBeenCalledOnce();
      await expect(sweep()).resolves.toMatchObject({ failed: 0, updated: 1 });
      expect(fake.migrateRequests.at(-1)).toEqual({ linearWorkspaceIds: ['workspace-2'] });
      expect(integration.migration.state).toMatchObject({ required: false, pending: [], lastError: null });
    });

    it('cancels a pending migration retry when its worker stops', async () => {
      fake.addLegacy(linearWorkspace());
      fake.nextMigrateReplies.push({ status: 500, body: { title: 'boom' } });
      const { integration, ctx } = await setup();
      const setTimeouts = vi.spyOn(globalThis, 'setTimeout');
      const clearTimeouts = vi.spyOn(globalThis, 'clearTimeout');
      const worker = await startMigrationWorker(integration, ctx);
      await vi.waitFor(() => expect(integration.migration.state.lastError).not.toBeNull());
      const retry = setTimeouts.mock.results[setTimeouts.mock.calls.findIndex(([, delay]) => delay === 60_000)];
      expect(retry).toBeDefined();

      await worker.stop();
      expect(clearTimeouts).toHaveBeenCalledWith(retry!.value);
    });

    it('schedules no retry for a sweep that fails after its worker stopped, and retries for the next run', async () => {
      fake.addLegacy(linearWorkspace());
      const { integration, ctx } = await setup();
      let fail: (error: Error) => void = () => {};
      const run = vi
        .spyOn(integration.migration, 'run')
        .mockImplementationOnce(() => new Promise((_resolve, reject) => (fail = reject)));
      const setTimeouts = vi.spyOn(globalThis, 'setTimeout');
      const retries = () => setTimeouts.mock.calls.filter(([, delay]) => delay === 60_000).length;
      const worker = await startMigrationWorker(integration, ctx);
      await vi.waitFor(() => expect(run).toHaveBeenCalledOnce());

      const stopping = worker.stop();
      fail(new Error('boom'));
      await stopping;
      await new Promise(resolve => setImmediate(resolve));
      expect(retries()).toBe(0);

      // A new run's failures still retry.
      run.mockRejectedValueOnce(new Error('boom again'));
      await worker.start();
      await vi.waitFor(() => expect(retries()).toBe(1));
    });

    it('lets org admins retry migration, and counts a workspace another deployment migrated as success', async () => {
      fake.addLegacy(linearWorkspace());
      const { app, integration } = await setup();
      const reconcile = vi.spyOn(integration, 'requestReconcile');
      fake.migratedElsewhere.add('workspace-1');
      const conflict = await app.request('/web/integrations/platform/linear/migrate', { method: 'POST' });
      expect(conflict.status).toBe(200);
      await expect(conflict.json()).resolves.toMatchObject({
        requested: ['workspace-1'],
        migration: { required: false },
      });
      expect(reconcile).toHaveBeenCalledOnce();
      expect(integration.diagnostics()).toMatchObject({ migration: { required: false, pending: [] } });
      await expect(integration.listWorkspaces()).resolves.toEqual([
        expect.objectContaining({ connectionId: 'conn-migrated-workspace-1', linearWorkspaceId: 'workspace-1' }),
      ]);

      // Nothing is left to migrate, so asking again sends no migrate request.
      const retried = await app.request('/web/integrations/platform/linear/migrate', { method: 'POST' });
      expect(retried.status).toBe(200);
      await expect(retried.json()).resolves.toMatchObject({ requested: [], migration: { required: false } });
      expect(fake.platform.count('POST', '/v2/integrations/linear/migrate')).toBe(1);
    });

    it('refuses the migrate route to non-admins', async () => {
      fake.addLegacy(linearWorkspace());
      const auth = fakeAuth();
      auth.isOrganizationAdmin.mockResolvedValue(false);
      const { app } = await setup({ auth });
      const response = await app.request('/web/integrations/platform/linear/migrate', { method: 'POST' });
      expect(response.status).toBe(403);
      expect(fake.platform.count('POST', '/v2/integrations/linear/migrate')).toBe(0);
    });
  });

  describe('Connect connections', () => {
    it('neither links nor lists an org Linear connection that is not linked to the project', async () => {
      const unlinked = fake.connect(linearWorkspace(), { linked: false });
      const { integration, ctx } = await setup();
      await Promise.all(integration.workers(ctx).map(async worker => worker.init(workerDeps())));
      await expect(integration.listWorkspaces()).resolves.toEqual([]);
      expect(fake.platform.count('POST', `/v2/projects/${fake.platform.projectId}/connections/${unlinked}`)).toBe(0);
    });

    it('serves a workspace with two connections from the newest and reports the other as its duplicate', async () => {
      const older = fake.connect(linearWorkspace(), {
        connectionId: 'conn-older',
        connectedAt: '2026-10-01T00:00:00.000Z',
      });
      const newer = fake.connect(linearWorkspace(), {
        connectionId: 'conn-newer',
        connectedAt: '2026-11-01T00:00:00.000Z',
      });
      const { app, integration } = await setup();
      await expect(integration.listWorkspaces()).resolves.toEqual([
        expect.objectContaining({ connectionId: newer, linearWorkspaceId: 'workspace-1' }),
      ]);
      await expect((await app.request('/web/linear/status')).json()).resolves.toMatchObject({
        duplicates: [{ connectionId: older, linearWorkspaceId: 'workspace-1', duplicateOf: newer }],
      });
      await integration.intake.listIssues({ connection: oauth, sourceIds: [project1SourceId] });
      expect(fake.ops('Intake').map(op => op.connectionId)).toEqual([newer]);
    });

    it('asks for a fresh connect when the platform says the connection needs reauth, but not for a provider 409', async () => {
      const revoked = fake.connect(linearWorkspace());
      fake.connect(linearWorkspace('workspace-2'));
      fake.override('workspace-2', 'Viewer', () => ({ status: 409, body: { errors: [{ message: 'Conflict' }] } }));
      const { integration } = await setup();
      // The listing still says active; the proxy answers with the platform's problem.
      const fakeProxy = fake.platform.proxy;
      fake.platform.proxy = (connectionId, path, query, body) =>
        connectionId === revoked
          ? {
              status: 409,
              body: { type: 'connection_needs_reauth', title: 'Reauth', status: 409 },
              contentType: 'application/problem+json',
            }
          : fakeProxy(connectionId, path, query, body);
      await expect(integration.intake.inventory()).resolves.toEqual({
        workspaces: [],
        duplicates: [],
        unusable: [{ connectionId: revoked, accountLabel: 'Acme', linearWorkspaceId: null }],
        // A provider 409 is a failed lookup, retried later, not a fresh connect.
        unidentified: [{ connectionId: 'conn-workspace-2', error: expect.any(String) }],
      });
    });

    it('identifies each connection once and keeps the identity until its connection changes', async () => {
      fake.connect(linearWorkspace());
      const { integration } = await setup();
      await integration.listWorkspaces();
      await integration.listWorkspaces();
      await integration.intake.listIssues({ connection: oauth, sourceIds: [project1SourceId] });
      expect(fake.ops('Viewer')).toHaveLength(1);
    });
  });

  describe('workers', () => {
    it('registers the issue reconcile worker and the migration worker, and no event poller', async () => {
      const { integration, ctx } = await setup();
      expect(
        integration
          .workers(ctx)
          .map(worker => worker.name)
          .sort(),
      ).toEqual(['linear-connect-migration-issue-reconcile', 'linear-issue-reconcile']);
    });

    it('keeps sweeping and migrating on a server that still sets the old off switches', async () => {
      vi.stubEnv('MASTRACODE_LINEAR_RECONCILE_ENABLED', 'false');
      vi.stubEnv('MASTRACODE_LINEAR_ISSUE_RECONCILE_ENABLED', 'false');
      fake.connect(linearWorkspace());
      fake.addLegacy(linearWorkspace('workspace-2', { name: 'Legacy' }));
      const { integration, ctx, seed } = await setup();
      const factoryProject = await seed.projects.create({
        orgId: 'org-1',
        userId: 'user-1',
        input: { name: 'Factory' },
      });
      await seed.intake.saveConfig({
        orgId: 'org-1',
        config: { linear: { enabled: true, sourceIds: [project1SourceId] } },
      });
      await seed.intake.setBinding({
        orgId: 'org-1',
        integrationId: 'linear',
        sourceId: project1SourceId,
        factoryProjectId: factoryProject.id,
      });
      const workers = integration.workers(ctx);
      expect(workers.map(worker => worker.name)).toEqual([
        'linear-issue-reconcile',
        'linear-connect-migration-issue-reconcile',
      ]);
      await Promise.all(workers.map(async worker => worker.init(workerDeps())));
      await Promise.all(workers.map(async worker => worker.start()));
      onTestFinished(async () => {
        await Promise.all(workers.map(async worker => worker.stop()));
      });
      // The migration worker migrates, and the reconcile worker files the issue it finds.
      await vi.waitFor(() => expect(fake.migrateRequests).toEqual([{ linearWorkspaceIds: ['workspace-2'] }]));
      await vi.waitFor(async () =>
        expect(
          (await seed.workItems.listDeferredDecisions('org-1', factoryProject.id)).map(
            record => (record.decision as { sourceKey?: string }).sourceKey,
          ),
        ).toEqual(['linear:ENG-42']),
      );
    });
  });

  it('does not expose the Platform credential through synthetic Linear connections', async () => {
    fake.connect(linearWorkspace());
    const integration = createIntegration();
    const storedConnection = await integration.storage.connections.get('org-1');
    const loadedConnection = await integration.loadConnection('org-1');
    if (!loadedConnection) throw new Error('Expected a connected Platform Linear workspace.');
    expect(storedConnection?.data.accessToken).not.toBe('platform-secret');
    expect(loadedConnection.accessToken).not.toBe('platform-secret');
    await expect(integration.getFreshAccessToken(loadedConnection)).resolves.not.toBe('platform-secret');
  });

  it('reports a workspace link slug only when exactly one workspace is connected', async () => {
    fake.connect(linearWorkspace());
    const other = fake.connect(linearWorkspace('workspace-2', { name: 'Other', urlKey: 'other' }));
    const integration = createIntegration();
    await expect(integration.checkConnection('org-1')).resolves.toMatchObject({
      connected: true,
      workspaceUrlKey: null,
    });

    fake.platform.orgConnections = fake.platform.orgConnections.filter(connection => connection.id !== other);
    integration.invalidateConnections();
    await expect(integration.checkConnection('org-1')).resolves.toMatchObject({
      connected: true,
      workspaceUrlKey: 'acme',
    });
  });

  it('checks the connection from a single workspace snapshot', async () => {
    fake.connect(linearWorkspace());
    fake.connect(linearWorkspace('workspace-2', { name: 'Other', urlKey: 'other' }));
    const integration = createIntegration();
    await expect(integration.checkConnection('org-1')).resolves.toMatchObject({
      connected: true,
      workspaceUrlKey: null,
    });
    expect(fake.platform.count('GET', `/v2/projects/${fake.platform.projectId}/connections`)).toBe(1);
  });

  it('resolves dispatch context with the platform-managed token when a workspace is connected', async () => {
    fake.connect(linearWorkspace());
    const resolved = await createIntegration().intake.resolveIntakeDispatch({
      orgId: 'org-1',
      externalSource: { type: 'issue', externalId: 'issue-1' },
    });
    expect(resolved).toMatchObject({ connection: { type: 'oauth' }, issueId: 'issue-1' });
    expect((resolved?.connection as { accessToken?: string }).accessToken).not.toBe('platform-secret');
  });

  it('resolves issue dispatch without a connected workspace and leaves the read to say it is unreachable', async () => {
    const integration = createIntegration();
    // `null` here would tell the reconciler the card is gone; an unreachable workspace isn't that.
    const dispatch = await integration.intake.resolveIntakeDispatch({
      orgId: 'org-1',
      externalSource: { type: 'issue', externalId: 'issue-1' },
    });
    expect(dispatch).toMatchObject({ issueId: 'issue-1' });
    await expect(integration.intake.getIssue({ ...dispatch!, issueId: 'issue-1' })).rejects.toMatchObject({
      status: 401,
    });
    await expect(
      integration.intake.resolveIntakeDispatch({
        orgId: 'org-1',
        externalSource: { type: 'pull-request', externalId: 'x' },
      }),
    ).resolves.toBeNull();
  });

  it('reports an unscoped issue as gone only once every workspace is reachable', async () => {
    fake.addLegacy(linearWorkspace('workspace-legacy', { issues: [linearIssue({ id: 'issue-legacy' })] }));
    fake.connect(linearWorkspace());
    const integration = createIntegration();
    // The legacy workspace hasn't moved yet, so its issue can't be called deleted.
    await expect(integration.intake.getIssue({ connection: oauth, issueId: 'issue-legacy' })).rejects.toMatchObject({
      status: 401,
      message: expect.stringContaining('has not finished'),
    });
    await expect(
      integration.intake.createComment({ connection: oauth, issueId: 'issue-legacy', body: 'hi' }),
    ).rejects.toMatchObject({ status: 401 });

    await integration.migration.run('admin');
    expect(integration.migration.settled).toBe(true);
    await expect(integration.intake.getIssue({ connection: oauth, issueId: 'issue-legacy' })).resolves.toMatchObject({
      id: 'issue-legacy',
    });
    await expect(integration.intake.getIssue({ connection: oauth, issueId: 'ENG-404' })).resolves.toBeNull();
  });

  it('refuses to report an unscoped issue as gone while a connection needs to be reconnected', async () => {
    fake.connect(linearWorkspace());
    fake.connect(linearWorkspace('workspace-2', { name: 'Other' }), { status: 'needs_reauth' });
    const integration = createIntegration();
    await integration.migration.refreshStatus();
    await expect(integration.intake.getIssue({ connection: oauth, issueId: 'ENG-404' })).rejects.toMatchObject({
      status: 401,
      message: expect.stringContaining('need to be reconnected'),
    });
  });

  it('refuses to report an unscoped issue as gone while a connection fails to identify its workspace', async () => {
    fake.connect(linearWorkspace());
    fake.connect(linearWorkspace('workspace-2', { issues: [linearIssue({ id: 'issue-2', identifier: 'OPS-1' })] }));
    fake.override('workspace-2', 'Viewer', () => ({ status: 503 }));
    const integration = createIntegration();
    await integration.migration.refreshStatus();
    await expect(integration.intake.getIssue({ connection: oauth, issueId: 'issue-2' })).rejects.toMatchObject({
      status: 401,
      message: expect.stringContaining("didn't answer"),
    });
    fake.overrides.delete('workspace-2:Viewer');
    await expect(integration.intake.getIssue({ connection: oauth, issueId: 'issue-2' })).resolves.toMatchObject({
      id: 'issue-2',
    });
  });

  it.each([
    { change: 'a move finishes', before: 'moving workspaces', after: null },
    { change: 'a move starts', before: null, after: 'moving workspaces' },
  ])('refuses to report an unscoped issue as gone when $change during the search', async ({ before, after }) => {
    fake.connect(linearWorkspace());
    let reason: string | null = before;
    const intake = new PlatformLinearIntake(createIntegration(), { unreachableWorkspaces: () => reason });
    fake.override('workspace-1', 'IssueDetail', () => {
      reason = after;
      return undefined;
    });

    await expect(intake.getIssue({ connection: oauth, issueId: 'issue-missing' })).rejects.toMatchObject({
      status: 401,
      message: expect.stringContaining('moving workspaces'),
    });
  });

  it('refuses to report an unscoped issue as gone when a connection fails to identify itself just once', async () => {
    fake.connect(linearWorkspace());
    fake.connect(linearWorkspace('workspace-2', { issues: [linearIssue({ id: 'issue-2', identifier: 'OPS-1' })] }));
    let failures = 0;
    fake.override('workspace-2', 'Viewer', () => (failures-- > 0 ? { status: 503 } : undefined));
    const integration = createIntegration();
    await integration.migration.refreshStatus();
    integration.intake.clearCaches();
    failures = 1;
    // The lookup searched a snapshot without workspace-2; a later snapshot that has it must not turn that into "gone".
    await expect(integration.intake.getIssue({ connection: oauth, issueId: 'issue-2' })).rejects.toMatchObject({
      status: 401,
    });
    await expect(integration.intake.getIssue({ connection: oauth, issueId: 'issue-2' })).resolves.toMatchObject({
      id: 'issue-2',
    });
  });

  it('knows which workspace a migrated connection served after a restart, so its fresh replacement unblocks "gone"', async () => {
    fake.addLegacy(linearWorkspace());
    const first = createIntegration();
    await first.migration.run('admin');
    const migrated = 'conn-migrated-workspace-1';
    fake.setStatus(migrated, 'needs_reauth');
    fake.connect(linearWorkspace(), { connectionId: 'conn-fresh', connectedAt: '2026-12-01T00:00:00.000Z' });
    // A new process has no identity cache; only the platform's migration status says what the stale connection served.
    const restarted = createIntegration();
    await restarted.migration.refreshStatus();
    await expect(restarted.intake.getIssue({ connection: oauth, issueId: 'ENG-404' })).resolves.toBeNull();
    await expect(restarted.intake.inventory()).resolves.toMatchObject({
      unusable: [{ connectionId: migrated, linearWorkspaceId: 'workspace-1' }],
    });
  });

  it('settles once a migrated workspace whose connection was deleted is served by a fresh connect', async () => {
    fake.addLegacy(linearWorkspace());
    const integration = createIntegration();
    await integration.migration.run('admin');
    fake.dropConnection('conn-migrated-workspace-1');
    fake.connect(linearWorkspace(), { connectionId: 'conn-fresh', connectedAt: '2026-12-01T00:00:00.000Z' });
    integration.invalidateConnections();
    await integration.migration.run('schedule');
    expect(integration.migration.settled).toBe(true);
    expect(fake.migrateRequests).toHaveLength(1);
  });

  it('settles when a migrated workspace lost its connection and nothing serves it, without migrating it again', async () => {
    fake.addLegacy(linearWorkspace());
    const integration = createIntegration();
    await integration.migration.run('admin');
    fake.dropConnection('conn-migrated-workspace-1');
    integration.invalidateConnections();
    await expect(integration.migration.run('schedule')).resolves.toMatchObject({ requested: [] });
    expect(integration.migration.settled).toBe(true);
    expect(integration.migration.state.notLinked).toEqual(['workspace-1']);
    // Like a disconnected workspace, a deleted connection's issues read as gone, so their cards can close.
    await expect(integration.intake.getIssue({ connection: oauth, issueId: 'ENG-42' })).resolves.toBeNull();
    await integration.migration.run('schedule');
    await integration.migration.run('admin');
    expect(fake.migrateRequests).toHaveLength(1);
  });

  it.each([
    { why: 'linking it failed', history: true },
    { why: 'no link history is stored yet', history: false },
  ])(
    "doesn't settle, so issues aren't read as gone, while a migrated workspace isn't linked because $why",
    async ({ history }) => {
      fake.addLegacy(linearWorkspace());
      await setup().then(other => other.integration.migration.run('admin'));
      // Migrated, but this project has never had the connection.
      fake.detach('conn-migrated-workspace-1');
      const { integration, ctx } = await setup();
      if (history) {
        integration.workers(ctx);
        fake.platform.linkReplies.set('conn-migrated-workspace-1', { status: 503 });
      }

      await integration.migration.run('schedule');

      expect(integration.migration.state.notLinked).toEqual(['workspace-1']);
      expect(integration.migration.settled).toBe(false);
      await expect(integration.intake.getIssue({ connection: oauth, issueId: 'ENG-42' })).rejects.toMatchObject({
        status: 401,
      });
    },
  );

  it("waits to migrate while a connection that may already serve the workspace doesn't answer", async () => {
    fake.addLegacy(linearWorkspace());
    // Connected through Connect directly, but its workspace lookup fails for now.
    fake.connect(linearWorkspace(), { connectionId: 'conn-direct' });
    fake.override('workspace-1', 'Viewer', () => ({ status: 503 }));
    const integration = createIntegration();

    await expect(integration.migration.run('schedule')).rejects.toThrow("didn't answer");
    expect(fake.migrateRequests).toEqual([]);
    expect(integration.migration.state).toMatchObject({ required: true, pending: ['workspace-1'] });

    fake.overrides.delete('workspace-1:Viewer');
    integration.intake.clearCaches();
    await expect(integration.migration.run('schedule')).resolves.toMatchObject({ requested: [] });
    // It did serve the workspace: migrating would have connected it twice.
    expect(fake.migrateRequests).toEqual([]);
  });

  it('never migrates a workspace again once migrated, nor relinks it after a detach, on a schedule or after a restart', async () => {
    fake.addLegacy(linearWorkspace());
    const first = await setup();
    first.integration.workers(first.ctx);
    await first.integration.migration.run('boot');
    expect(fake.platform.linked.has('conn-migrated-workspace-1')).toBe(true);
    fake.detach('conn-migrated-workspace-1');

    first.integration.invalidateConnections();
    await expect(first.integration.migration.run('schedule')).resolves.toMatchObject({ requested: [], linked: [] });
    await expect(first.integration.migration.run('admin')).resolves.toMatchObject({ requested: [], linked: [] });
    // A restart reads the same project's link history from storage.
    const restarted = createIntegration();
    restarted.workers(first.ctx);
    await expect(restarted.migration.run('boot')).resolves.toMatchObject({ requested: [], linked: [] });

    expect(fake.migrateRequests).toEqual([{ linearWorkspaceIds: ['workspace-1'] }]);
    expect(fake.platform.linked.has('conn-migrated-workspace-1')).toBe(false);
    expect(fake.platform.orgConnections.filter(c => c.integrationId === 'linear')).toHaveLength(1);
    expect(restarted.migration.state).toMatchObject({ required: false, pending: [], notLinked: ['workspace-1'] });
    expect(restarted.diagnostics()).toMatchObject({ migration: { notLinked: ['workspace-1'] } });
  });

  it('links a workspace another project migrated, without migrating it again, once', async () => {
    fake.addLegacy(linearWorkspace());
    const other = await setup();
    other.integration.workers(other.ctx);
    await other.integration.migration.run('boot');
    // This project has never had the connection: as if only the other project's migration linked it.
    fake.detach('conn-migrated-workspace-1');

    const { integration, ctx } = await setup();
    integration.workers(ctx);
    const reconcile = vi.spyOn(integration, 'requestReconcile');
    await expect(integration.migration.run('boot')).resolves.toMatchObject({
      requested: [],
      linked: ['conn-migrated-workspace-1'],
    });
    expect(fake.migrateRequests).toHaveLength(1);
    expect(integration.migration.state).toMatchObject({ required: false, notLinked: [] });
    expect(reconcile).toHaveBeenCalled();
    await expect(integration.listWorkspaces()).resolves.toEqual([
      expect.objectContaining({ linearWorkspaceId: 'workspace-1' }),
    ]);

    // Once had, a later detach is respected.
    fake.detach('conn-migrated-workspace-1');
    integration.invalidateConnections();
    await expect(integration.migration.run('schedule')).resolves.toMatchObject({ linked: [] });
    expect(fake.platform.linked.has('conn-migrated-workspace-1')).toBe(false);
  });

  it('links no migrated connection when it has no link history to tell a detach from a first link', async () => {
    fake.addLegacy(linearWorkspace());
    const other = createIntegration();
    await other.migration.run('admin');
    fake.detach('conn-migrated-workspace-1');
    const integration = createIntegration();
    await expect(integration.migration.run('boot')).resolves.toMatchObject({ requested: [], linked: [] });
    expect(fake.platform.linked.has('conn-migrated-workspace-1')).toBe(false);
  });

  it('stops counting a stale connection that needs a fresh connect once a newer one serves its workspace', async () => {
    const stale = fake.connect(linearWorkspace(), {
      connectionId: 'conn-stale',
      connectedAt: '2026-10-01T00:00:00.000Z',
    });
    const integration = createIntegration();
    await integration.migration.refreshStatus();
    await integration.listWorkspaces(); // Factory has seen the stale connection serve workspace-1.
    fake.setStatus(stale, 'needs_reauth');
    fake.connect(linearWorkspace(), { connectionId: 'conn-fresh', connectedAt: '2026-11-01T00:00:00.000Z' });
    integration.invalidateConnections();
    await expect(integration.intake.getIssue({ connection: oauth, issueId: 'ENG-404' })).resolves.toBeNull();
  });

  it('ignores expired duplicates of a connected workspace after a restart', async () => {
    for (const connectionId of ['conn-stale-a', 'conn-stale-b', 'conn-stale-c']) {
      fake.setStatus(fake.connect(linearWorkspace(), { connectionId }), 'needs_reauth');
    }
    fake.connect(linearWorkspace(), { connectionId: 'conn-working' });
    const integration = createIntegration(); // Has never seen the expired ones work.
    await integration.migration.refreshStatus();

    await expect(integration.intake.getIssue({ connection: oauth, issueId: 'ENG-404' })).resolves.toBeNull();
  });

  it.each([
    [
      'listing workspaces',
      async (integration: ReturnType<typeof createIntegration>) => (await integration.listWorkspaces())[0],
    ],
    [
      'handling an event',
      (integration: ReturnType<typeof createIntegration>) => integration.intake.connectionWorkspace('conn-1'),
    ],
  ])('identifies a connection reconnected to another workspace again when %s', async (_when, workspaceOf) => {
    const connectionId = fake.connect(linearWorkspace(), { connectionId: 'conn-1' });
    const integration = createIntegration();
    await integration.listWorkspaces();
    fake.setStatus(connectionId, 'needs_reauth');
    integration.invalidateConnections();
    await integration.intake.inventory();

    // The platform keeps the connection's id and `connectedAt` across a reconnect.
    fake.platform.orgConnections.length = 0;
    fake.connect(linearWorkspace('workspace-2', { name: 'Other' }), { connectionId });
    integration.invalidateConnections();

    await expect(workspaceOf(integration)).resolves.toMatchObject({ linearWorkspaceId: 'workspace-2' });
  });

  it("says a migrated connection can't be reconnected in place", async () => {
    fake.addLegacy(linearWorkspace());
    const { app, integration } = await setup();
    await integration.migration.run('boot');
    fake.setStatus('conn-migrated-workspace-1', 'needs_reauth');
    integration.invalidateConnections();

    await expect((await app.request('/web/linear/status')).json()).resolves.toMatchObject({
      requiresReconnect: [{ connectionId: 'conn-migrated-workspace-1', reconnectable: false }],
    });
  });

  it('keeps a pre-migration reconcile from marking a card missing, so the post-migration reconcile refreshes it', async () => {
    fake.addLegacy(linearWorkspace());
    const seed = await createPlatformStorageForTests();
    const project = await seed.projects.create({ orgId: 'org-1', userId: 'user-1', input: { name: 'Factory' } });
    const { item } = await seed.workItems.upsert({
      orgId: project.orgId,
      userId: project.createdBy,
      factoryProjectId: project.id,
      input: {
        externalSource: { integrationId: 'linear', type: 'issue', externalId: 'linear:ENG-42', url: linearIssue().url },
        title: 'ENG-42: Fix intake',
        stages: ['planning'],
        sessions: {},
        metadata: { linearIssueId: 'issue-1' },
      },
    });
    const integration = createIntegration();
    const reconcile = attachLinearIssueReconciler(integration, {
      storage: { projects: seed.projects, intake: seed.intake },
      runtime: { configVersion: 'v1', workItems: seed.workItems, boards: createBoardRegistry() },
    })!;
    const metadata = async () =>
      (await seed.workItems.get({ orgId: project.orgId, id: item.id }))?.workItem.metadata ?? {};

    // Boot: the reconcile runs before the workspace has moved. A failure, retried later; not "gone".
    await expect(reconcile()).resolves.toMatchObject({ checked: 1, missing: 0, failed: 1 });
    expect(await metadata()).not.toHaveProperty(EXTERNAL_SOURCE_MISSING_KEY);

    await integration.migration.run('boot');
    await expect(reconcile()).resolves.toMatchObject({ checked: 1, updated: 1, missing: 0, failed: 0 });
    expect(await metadata()).toMatchObject({ identifier: 'ENG-42', linearStateType: 'unstarted' });
  });

  it('lists connected workspace projects and teams as Intake sources', async () => {
    fake.connect(linearWorkspace());
    fake.connect(linearWorkspace('old'), { status: 'needs_reauth' });
    await expect(createIntegration().intake.listSources({ orgId: 'org-1', userId: 'user-1' })).resolves.toEqual([
      {
        id: project1SourceId,
        name: 'Platform',
        type: 'project',
        metadata: expect.objectContaining({ workspaceId: 'workspace-1', workspaceName: 'Acme', state: 'started' }),
      },
      {
        id: team1SourceId,
        name: 'Engineering',
        type: 'team',
        metadata: expect.objectContaining({ workspaceId: 'workspace-1', workspaceName: 'Acme', teamKey: 'ENG' }),
      },
    ]);
    expect(fake.ops().every(op => op.workspaceId === 'workspace-1')).toBe(true);
  });

  it('normalizes active project issues and filters labels client-side', async () => {
    fake.connect(
      linearWorkspace('workspace-1', {
        issues: [
          linearIssue(),
          linearIssue({ id: 'issue-2', identifier: 'ENG-43', labels: [{ id: 'label-2', name: 'feature' }] }),
        ],
      }),
    );
    await expect(
      createIntegration().intake.listIssues({ connection: oauth, sourceIds: [project1SourceId], labels: ['bug'] }),
    ).resolves.toEqual({
      issues: [
        expect.objectContaining({
          id: 'issue-1',
          identifier: 'ENG-42',
          // Must match the intake binding key so board routing can resolve it.
          sourceId: project1SourceId,
          source: 'ENG',
          stateType: 'unstarted',
          priority: 'High',
          assignee: 'Ada',
          labels: ['bug'],
        }),
      ],
      nextCursor: null,
    });
    expect(fake.ops('Intake')).toEqual([
      expect.objectContaining({
        workspaceId: 'workspace-1',
        variables: expect.objectContaining({
          projectIds: ['project-1'],
          stateTypes: ['triage', 'backlog', 'unstarted', 'started'],
        }),
      }),
    ]);
    expect(fake.ops('Intake')[0]!.variables).not.toHaveProperty('labels');
  });

  it('does not fetch issues from attribution-only workspaces', async () => {
    fake.connect(linearWorkspace());
    fake.connect(
      linearWorkspace('workspace-2', {
        name: 'Other',
        projects: [{ id: 'project-2', name: 'Other project', state: 'started', teams: [] }],
      }),
    );
    fake.override('workspace-2', 'Intake', () => ({ status: 503 }));
    const result = await createIntegration().intake.listIssues({
      connection: oauth,
      sourceIds: [project1SourceId],
      attributionSourceIds: [project1SourceId, project2SourceId],
    });
    expect(result.issues).toEqual([expect.objectContaining({ id: 'issue-1', sourceId: project1SourceId })]);
    expect(fake.ops('Intake').some(op => op.workspaceId === 'workspace-2')).toBe(false);
  });

  it('does not discover sources from attribution-only workspaces during team intake', async () => {
    fake.connect(linearWorkspace('workspace-1', { issues: [linearIssue({ project: null })] }));
    fake.connect(linearWorkspace('workspace-2', { name: 'Other' }));
    fake.override('workspace-2', 'Teams', () => ({ status: 503 }));
    const result = await createIntegration().intake.listIssues({
      connection: oauth,
      sourceIds: [team1SourceId],
      attributionSourceIds: [team1SourceId, project2SourceId],
    });
    expect(result.issues).toEqual([expect.objectContaining({ id: 'issue-1', sourceId: team1SourceId })]);
    expect(fake.ops('Teams').some(op => op.workspaceId === 'workspace-2')).toBe(false);
    expect(fake.ops('Projects')).toEqual([]);
  });

  it('lists a team source with teamIds (no projectIds) and returns projectless issues', async () => {
    fake.connect(
      linearWorkspace('workspace-1', {
        issues: [linearIssue({ id: 'issue-9', identifier: 'ENG-9', project: null, labels: [] })],
      }),
    );
    const result = await createIntegration().intake.listIssues({ connection: oauth, sourceIds: [team1SourceId] });
    expect(result.issues).toEqual([
      expect.objectContaining({ id: 'issue-9', identifier: 'ENG-9', sourceId: team1SourceId }),
    ]);
    const [intake] = fake.ops('Intake');
    expect(intake!.variables).toMatchObject({
      teamIds: ['team-1'],
      stateTypes: ['triage', 'backlog', 'unstarted', 'started'],
    });
    expect(intake!.variables).not.toHaveProperty('projectIds');
  });

  it('dedupes an issue selected via both a team and its project, project wins (most-specific)', async () => {
    fake.connect(
      linearWorkspace('workspace-1', {
        issues: [linearIssue(), linearIssue({ id: 'issue-2', identifier: 'ENG-99', project: null, labels: [] })],
      }),
    );
    const result = await createIntegration().intake.listIssues({
      connection: oauth,
      sourceIds: [project1SourceId, team1SourceId],
    });
    expect(result.issues).toHaveLength(2);
    expect(result.issues.find(issue => issue.id === 'issue-1')!.sourceId).toBe(project1SourceId);
    expect(result.issues.find(issue => issue.id === 'issue-2')!.sourceId).toBe(team1SourceId);
  });

  it('keeps a selected-project issue out of an earlier team page', async () => {
    fake.connect(linearWorkspace());
    fake.override('workspace-1', 'Intake', variables =>
      variables.projectIds ? issuePage([], { hasNextPage: true, endCursor: 'project-next' }) : undefined,
    );
    const result = await createIntegration().intake.listIssues({
      connection: oauth,
      sourceIds: [project1SourceId, team1SourceId],
    });
    expect(result.issues).toEqual([]);
    expect(result.nextCursor).not.toBeNull();
  });

  it('fetches issue details with comments and creates comments through the source workspace', async () => {
    const issue = linearIssue();
    fake.connect(linearWorkspace('workspace-1', { comments: { 'issue-1': [linearComment(issue)] } }));
    const integration = createIntegration();

    await expect(
      integration.intake.getIssue({ connection: oauth, sourceId: project1SourceId, issueId: 'ENG-42' }),
    ).resolves.toEqual(
      expect.objectContaining({
        description: 'Issue body',
        commentCount: 1,
        comments: [{ author: 'Ada', body: 'Looking now', createdAt: '2026-07-03T00:00:00Z' }],
      }),
    );
    await expect(
      integration.intake.createComment({
        connection: oauth,
        sourceId: project1SourceId,
        issueId: 'ENG-42',
        body: 'Done',
      }),
    ).resolves.toEqual({ id: 'comment-2', url: `${issue.url}#comment-2` });
    expect(fake.ops('IssueDetail')[0]!.variables).toMatchObject({ id: 'ENG-42' });
    // Writes take the issue's UUID, not its identifier.
    expect(fake.ops('CommentCreate')[0]!.variables).toEqual({ input: { issueId: 'issue-1', body: 'Done' } });
  });

  it('uses an opaque team source for issue reads, comments, and updates', async () => {
    fake.connect(linearWorkspace());
    fake.connect(linearWorkspace('workspace-2'));
    const integration = createIntegration();

    await expect(
      integration.intake.getIssue({ connection: oauth, sourceId: team1SourceId, issueId: 'ENG-42' }),
    ).resolves.toMatchObject({ id: 'issue-1' });
    await expect(
      integration.intake.createComment({ connection: oauth, sourceId: team1SourceId, issueId: 'ENG-42', body: 'Done' }),
    ).resolves.toMatchObject({ id: 'comment-1' });
    await expect(
      integration.intake.updateIssue({
        connection: oauth,
        sourceId: team1SourceId,
        issueId: 'ENG-42',
        state: { kind: 'byType', stateType: 'completed' },
      }),
    ).resolves.toMatchObject({ id: 'issue-1', stateType: 'completed' });
    expect(fake.ops('UpdateIssueState')).toEqual([expect.objectContaining({ workspaceId: 'workspace-1' })]);
    const dataOps = fake.ops().filter(op => op.operation !== 'Viewer');
    expect(dataOps.every(op => op.workspaceId === 'workspace-1')).toBe(true);
  });

  it('resolves a byType target to a workflow state and updates the Linear issue', async () => {
    fake.connect(linearWorkspace());
    const result = await createIntegration().intake.updateIssue({
      connection: oauth,
      sourceId: project1SourceId,
      issueId: 'issue-1',
      state: { kind: 'byType', stateType: 'completed' },
    });
    expect(result).toMatchObject({ id: 'issue-1', state: 'Done', stateType: 'completed', projectId: project1SourceId });
    expect(fake.ops('UpdateIssueState')).toEqual([
      expect.objectContaining({ workspaceId: 'workspace-1', variables: { id: 'issue-1', stateId: 'state-done' } }),
    ]);
  });

  it('skips the update when the current byType state already matches', async () => {
    fake.connect(linearWorkspace());
    const result = await createIntegration().intake.updateIssue({
      connection: oauth,
      sourceId: project1SourceId,
      issueId: 'issue-1',
      state: { kind: 'byType', stateType: 'unstarted' },
    });
    expect(result).toMatchObject({ stateType: 'unstarted', projectId: project1SourceId });
    expect(fake.ops('UpdateIssueState')).toEqual([]);
  });

  it('returns null when no workflow state matches the byType target', async () => {
    fake.connect(
      linearWorkspace('workspace-1', {
        states: { 'team-1': [{ id: 'state-todo', name: 'Todo', type: 'unstarted', position: 1 }] },
      }),
    );
    await expect(
      createIntegration().intake.updateIssue({
        connection: oauth,
        sourceId: project1SourceId,
        issueId: 'issue-1',
        state: { kind: 'byType', stateType: 'completed' },
      }),
    ).resolves.toBeNull();
    expect(fake.ops('UpdateIssueState')).toEqual([]);
  });

  it("returns null when Linear can't list the team's workflow states", async () => {
    fake.connect(linearWorkspace());
    fake.override('workspace-1', 'TeamStates', () => graphql({ team: null }));
    await expect(
      createIntegration().intake.updateIssue({
        connection: oauth,
        sourceId: project1SourceId,
        issueId: 'issue-1',
        state: { kind: 'byType', stateType: 'completed' },
      }),
    ).resolves.toBeNull();
    expect(fake.ops('UpdateIssueState')).toEqual([]);
  });

  it('searches connected workspaces when issue operations have no source id and returns null when none has it', async () => {
    fake.connect(linearWorkspace());
    fake.connect(linearWorkspace('workspace-2', { name: 'Second' }));
    const integration = createIntegration();
    await integration.migration.refreshStatus();
    await expect(integration.intake.getIssue({ connection: oauth, issueId: 'ENG-404' })).resolves.toBeNull();
    expect(
      fake
        .ops('IssueDetail')
        .map(op => op.workspaceId)
        .sort(),
    ).toEqual(['workspace-1', 'workspace-2']);
  });

  it('probes only routed workspaces while retaining complete source precedence', async () => {
    const workspace2TeamSource = encodeTeamSourceId('workspace-2', 'team-2');
    fake.connect(linearWorkspace());
    fake.connect(
      linearWorkspace('workspace-2', {
        issues: [
          linearIssue({ id: 'issue-correct', project: null, team: { id: 'team-2', key: 'ENG', name: 'Engineering' } }),
        ],
      }),
    );
    fake.override('workspace-1', 'IssueDetail', () => ({ status: 503 }));
    await expect(
      createIntegration().fetchIssueDetail(
        'unused-provider-token',
        'ENG-42',
        [project1SourceId, team1SourceId, workspace2TeamSource],
        [workspace2TeamSource],
      ),
    ).resolves.toMatchObject({ id: 'issue-correct', workspaceId: 'workspace-2', teamId: 'team-2' });
    expect(fake.ops('IssueDetail').map(op => op.workspaceId)).toEqual(['workspace-2']);
  });

  it('tracks independent cursors when selected projects span workspaces', async () => {
    fake.connect(linearWorkspace());
    fake.connect(
      linearWorkspace('workspace-2', {
        name: 'Second',
        projects: [{ id: 'project-2', name: 'Product', state: 'started', teams: [] }],
      }),
    );
    fake.override('workspace-2', 'Intake', () =>
      issuePage([linearIssue({ id: 'issue-2', identifier: 'ENG-43', project: { id: 'project-2' } })], {
        hasNextPage: true,
        endCursor: 'next-2',
      }),
    );
    const integration = createIntegration();
    const result = await integration.intake.listItems({
      orgId: 'org-1',
      userId: 'user-1',
      sourceIds: [project1SourceId, project2SourceId],
    });
    expect(result.items).toHaveLength(2);
    expect(JSON.parse(Buffer.from(result.nextCursor!, 'base64url').toString('utf8'))).toEqual({
      v: 1,
      sourceSet: expect.any(String),
      cursors: [null, 'next-2'],
    });
    await expect(
      integration.intake.listItems({
        orgId: 'org-1',
        userId: 'user-1',
        sourceIds: [project1SourceId],
        cursor: result.nextCursor!,
      }),
    ).rejects.toMatchObject({ code: 'invalid_cursor' });
  });

  it('rejects a team page that hands back the cursor it was asked for', async () => {
    fake.connect(linearWorkspace());
    // Every page claims more follows and repeats the same cursor.
    fake.override('workspace-1', 'Teams', () =>
      graphql({
        teams: {
          nodes: [{ id: 'team-1', key: 'ENG', name: 'Engineering' }],
          pageInfo: { hasNextPage: true, endCursor: 'stuck' },
        },
      }),
    );
    await expect(
      createIntegration().intake.listIssues({
        connection: oauth,
        sourceIds: [team1SourceId],
        attributionSourceIds: [team1SourceId],
      }),
    ).rejects.toMatchObject({ code: 'invalid_cursor' });
    // The first page is asked without a cursor and the second with it; nothing beyond that.
    expect(fake.ops('Teams')).toHaveLength(2);
  });

  it('rejects an issue page that hands back the cursor it was asked for', async () => {
    fake.connect(linearWorkspace());
    fake.override('workspace-1', 'Intake', () => issuePage([linearIssue()], { hasNextPage: true, endCursor: 'stuck' }));
    const integration = createIntegration();
    const first = await integration.intake.listItems({
      orgId: 'org-1',
      userId: 'user-1',
      sourceIds: [project1SourceId],
    });
    expect(first.nextCursor).not.toBeNull();
    await expect(
      integration.intake.listItems({
        orgId: 'org-1',
        userId: 'user-1',
        sourceIds: [project1SourceId],
        cursor: first.nextCursor!,
      }),
    ).rejects.toMatchObject({ code: 'invalid_cursor' });
  });

  it('propagates Linear rate limits through Linear capabilities', async () => {
    fake.connect(linearWorkspace());
    fake.override('workspace-1', 'Projects', () => ({
      status: 429,
      body: { errors: [{ message: 'Rate limited', extensions: { code: 'RATELIMITED' } }] },
      headers: { 'retry-after': '11' },
    }));
    await expect(
      createIntegration().intake.listIssues({ connection: oauth, sourceIds: [project1SourceId] }),
    ).rejects.toMatchObject({ status: 429, code: 'RATELIMITED', retryAfterSeconds: 11 });
  });

  it('rejects GitHub-style app-installation connections', async () => {
    await expect(
      createIntegration().intake.listIssues({
        connection: { type: 'app-installation', installationId: 7 },
        sourceIds: ['project-1'],
      }),
    ).rejects.toThrow('Linear capabilities require an OAuth connection.');
  });

  it('exposes platform-backed route and agent-tool surfaces', async () => {
    fake.connect(linearWorkspace());
    const { app, integration, seed, ctx } = await setup();
    const projectRecord = await seed.projects.create({ orgId: 'org-1', userId: 'user-1', input: { name: 'Acme app' } });
    const routes = integration.routes(ctx);
    expect(integration.id).toBe('linear');
    expect(integration.intake).toBeDefined();
    expect('versionControl' in integration).toBe(false);
    expect(routes.map(route => route.path)).toEqual(
      expect.arrayContaining([
        '/web/integrations/platform/linear/migrate',
        '/web/linear/status',
        '/web/linear/projects',
        '/web/linear/teams',
      ]),
    );
    // Workspaces connect through Connect sessions, never Linear OAuth.
    expect(routes.some(route => route.path.startsWith('/auth/linear/'))).toBe(false);

    await expect((await app.request('/web/linear/status')).json()).resolves.toMatchObject({
      enabled: true,
      connected: true,
      reason: 'ready',
      workspace: { name: 'Acme', urlKey: 'acme' },
      migration: { required: false, pending: [], skipped: [] },
    });
    const teams = await app.request('/web/linear/teams');
    expect(teams.status).toBe(200);
    await expect(teams.json()).resolves.toEqual({
      workspaceErrors: [],
      teams: [{ id: 'team-1', key: 'ENG', name: 'Engineering', workspaceId: 'workspace-1', sourceId: team1SourceId }],
    });
    expect(
      integration.sourceMatchesIssue(team1SourceId, { workspaceId: 'workspace-1', projectId: null, teamId: 'team-1' }),
    ).toBe(true);
    const requestContext = new RequestContext();
    requestContext.set('controller', { resourceId: projectRecord.id, getState: () => ({}) });
    await expect(integration.agentTools({ requestContext })).resolves.toEqual(
      expect.objectContaining({ linear_get_issue: expect.anything(), linear_create_comment: expect.anything() }),
    );
    expect(integration.diagnostics()).toEqual({
      configured: true,
      mode: 'platform',
      endpointHost: new URL(fake.platform.baseUrl).host,
      migration: { required: false, pending: [], skipped: [] },
    });
    expect(JSON.stringify(integration.diagnostics())).not.toContain('platform-secret');
  });

  it('edits only the selected workspace and returns the issue confirmed by Linear', async () => {
    fake.connect(linearWorkspace());
    const uuid = '00000000-0000-4000-8000-000000000042';
    const target = linearIssue({ id: uuid, url: 'https://linear.app/other/issue/ENG-42' });
    const other = fake.connect(linearWorkspace('workspace-2', { issues: [target] }));
    const { integration, seed } = await setup();
    const project = await seed.projects.create({ orgId: 'org-1', userId: 'user-1', input: { name: 'Acme app' } });
    const requestContext = new RequestContext();
    requestContext.set('controller', { resourceId: 'board-run', getState: () => ({ factoryProjectId: project.id }) });
    const tools = await integration.agentTools({ requestContext });
    const edit = tools.linear_edit_issue!.execute!;
    const states = tools.linear_list_issue_states!.execute!;
    const sourceId = encodeSourceId('workspace-2', 'project-1');

    await expect(edit({ issue: 'ENG-42', title: 'Wrong workspace' })).resolves.toMatchObject({
      error: expect.stringContaining('Use the issue UUID or pass a sourceId'),
    });
    await expect(states({ issue: 'ENG-42', sourceId })).resolves.toEqual({
      states: [
        { id: 'state-todo', name: 'Todo', type: 'unstarted' },
        { id: 'state-done', name: 'Done', type: 'completed' },
      ],
    });
    expect(fake.ops('TeamStates')).toEqual([
      expect.objectContaining({ connectionId: other, variables: { teamId: 'team-1' } }),
    ]);
    await expect(edit({ issue: uuid, state: 'missing', title: 'Do not persist' })).resolves.toMatchObject({
      error: expect.stringContaining('was not found'),
      availableStates: ['Todo', 'Done'],
    });
    expect(fake.ops('EditIssue')).toEqual([]);

    const description = '  **Updated**\n';
    await expect(edit({ issue: 'ENG-42', sourceId, title: 'Edited', description, state: 'done' })).resolves.toEqual({
      identifier: 'ENG-42',
      url: target.url,
      title: 'Edited',
      description,
      state: { id: 'state-done', name: 'Done', type: 'completed' },
    });
    await expect(edit({ issue: uuid, description: null })).resolves.toMatchObject({ description: null });
    expect(fake.ops('EditIssue').map(({ connectionId, variables }) => [connectionId, variables])).toEqual([
      [other, { id: uuid, input: { title: 'Edited', description, stateId: 'state-done' } }],
      [other, { id: uuid, input: { description: null } }],
    ]);
    await expect(integration.intake.getIssue({ connection: oauth, issueId: uuid })).resolves.toMatchObject({
      title: 'Edited',
      description: null,
      state: 'Done',
    });
    await expect(
      integration.intake.getIssue({ connection: oauth, issueId: 'ENG-42', sourceId: project1SourceId }),
    ).resolves.toMatchObject({
      title: 'Fix intake',
      description: 'Issue body',
      state: 'Todo',
    });
  });

  it('explains a missing OAuth scope without treating an issue access denial as a reconnect', async () => {
    fake.connect(linearWorkspace());
    const { integration, seed } = await setup();
    await integration.migration.refreshStatus();
    const project = await seed.projects.create({ orgId: 'org-1', userId: 'user-1', input: { name: 'Acme app' } });
    const requestContext = new RequestContext();
    requestContext.set('controller', { resourceId: project.id, getState: () => ({}) });
    const edit = (await integration.agentTools({ requestContext })).linear_edit_issue!.execute!;
    fake.override('workspace-1', 'EditIssue', () => ({
      status: 400,
      body: { errors: [{ message: 'Missing required OAuth scope: issues:create' }] },
    }));
    await expect(edit({ issue: 'ENG-42', title: 'After reconnect' })).resolves.toEqual({
      error: 'Reconnect Linear in Settings to grant issue update permissions.',
    });
    fake.override('workspace-1', 'EditIssue', () => ({
      status: 403,
      body: { errors: [{ message: 'You do not have access to this issue' }] },
    }));
    await expect(edit({ issue: 'ENG-42', title: 'After reconnect' })).resolves.toMatchObject({
      error: expect.stringContaining('You do not have access to this issue'),
    });
    fake.dropConnection('conn-workspace-1');
    const reconnected = fake.connect(linearWorkspace(), { connectionId: 'new-grant' });
    integration.invalidateConnections();
    fake.overrides.delete('workspace-1:EditIssue');
    await expect(edit({ issue: 'ENG-42', title: 'After reconnect' })).resolves.toMatchObject({
      title: 'After reconnect',
    });
    expect(fake.ops('EditIssue').at(-1)?.connectionId).toBe(reconnected);
  });

  it('runs custom Linear rules on Platform issues from the sweep, not from board reads', async () => {
    fake.connect(linearWorkspace());
    const onEvent = vi.fn();
    const { app, seed, ctx, integration } = await setup({ rules: { issueObserved: onEvent } });
    const projectRecord = await seed.projects.create({ orgId: 'org-1', userId: 'user-1', input: { name: 'Acme app' } });
    await seed.intake.saveConfig({
      orgId: 'org-1',
      config: { linear: { enabled: true, sourceIds: [project1SourceId] } },
    });
    // The sweep only ingests sources explicitly bound to the project.
    await seed.intake.setBinding({
      orgId: 'org-1',
      userId: 'user-1',
      integrationId: 'linear',
      sourceId: project1SourceId,
      factoryProjectId: projectRecord.id,
    });

    const detail = await app.request(`/web/linear/issues/ENG-42?factoryProjectId=${projectRecord.id}`);

    expect(detail.status).toBe(200);
    await expect(detail.json()).resolves.toMatchObject({
      identifier: 'ENG-42',
      title: 'Fix intake',
      description: 'Issue body',
    });
    expect(onEvent).not.toHaveBeenCalled();
    await expect(attachLinearIssueReconciler(integration, ctx)?.()).resolves.toMatchObject({ observed: 1, failed: 0 });
    expect(onEvent).toHaveBeenCalledOnce();
    expect(onEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        event: 'issueObserved',
        issue: expect.objectContaining({ id: 'issue-1', identifier: 'ENG-42' }),
      }),
    );
  });

  it('files a new issue from its webhook in the project that bound its team, and reconcile keeps one card', async () => {
    const connectionId = fake.connect(linearWorkspace());
    // Full storage, for the stored intake routes the dispatcher files a card by.
    const storage = await createFactoryStorageForTests();
    const { seed, ctx, integration, runtime } = await setup({}, storage);
    // Applies the card decisions Linear's rules defer, as the Factory's dispatcher does.
    const dispatcher = new FactoryDecisionDispatcher({
      controller: {} as never,
      storage: seed.workItems,
      boards: runtime.boards,
      transitionService: new FactoryTransitionService({
        storage: seed.workItems,
        boards: runtime.boards,
        configVersion: runtime.configVersion,
      }),
      intakeRoutes: storage.boards,
      ownerId: 'linear-webhook-test',
    });
    const dispatch = () => dispatcher.runOnce(new Date(Date.now() + 60_000));
    const bound = await seed.projects.create({ orgId: 'org-1', userId: 'user-1', input: { name: 'Bound' } });
    const unbound = await seed.projects.create({ orgId: 'org-1', userId: 'user-1', input: { name: 'Unbound' } });
    await seed.intake.saveConfig({ orgId: 'org-1', config: { linear: { enabled: true, sourceIds: [team1SourceId] } } });
    await seed.intake.setBinding({
      orgId: 'org-1',
      userId: 'user-1',
      integrationId: 'linear',
      sourceId: team1SourceId,
      factoryProjectId: bound.id,
    });
    const linearCards = async (factoryProjectId: string) =>
      (await seed.workItems.listShared({ orgId: 'org-1', factoryProjectId })).filter(
        item => item.externalSource?.integrationId === 'linear',
      );

    await integration.connectEventRoute(ctx)!.handle({
      id: '1763035200000-0',
      timestamp: 1_763_035_200_000,
      connectionId,
      integrationId: 'linear',
      eventType: 'Issue.create',
      sourceEventId: 'delivery-new-issue',
      dedupeKey: 'delivery-new-issue',
      unverified: false,
      payload: {
        action: 'create',
        type: 'Issue',
        organizationId: 'workspace-1',
        url: 'https://linear.app/acme/issue/ENG-42',
        createdAt: '2026-07-02T00:00:00.000Z',
        data: {
          id: 'issue-1',
          identifier: 'ENG-42',
          title: 'Fix intake',
          url: 'https://linear.app/acme/issue/ENG-42',
          state: { name: 'Todo', type: 'unstarted' },
          teamId: 'team-1',
          team: { id: 'team-1', key: 'ENG', name: 'Engineering' },
          projectId: 'project-1',
          labels: [{ name: 'bug' }],
          priorityLabel: 'High',
          createdAt: '2026-07-01T00:00:00Z',
          // Older than the revision the reconcile reads, so the reconcile is not a replay of this delivery.
          updatedAt: '2026-07-01T12:00:00Z',
        },
      },
    });
    await dispatch();

    const filed = await linearCards(bound.id);
    expect(filed).toHaveLength(1);
    expect(filed[0]).toMatchObject({
      externalSource: { externalId: 'linear:ENG-42' },
      workItem: { metadata: expect.objectContaining({ linearIssueId: 'issue-1' }) },
    });
    expect(await linearCards(unbound.id)).toEqual([]);

    await expect(attachLinearIssueReconciler(integration, ctx)?.()).resolves.toMatchObject({ observed: 1, failed: 0 });
    await dispatch();
    expect((await linearCards(bound.id)).map(item => item.id)).toEqual([filed[0]!.id]);
    expect(await linearCards(unbound.id)).toEqual([]);
  });

  it('reconciles every five minutes by default, unless the interval is set', () => {
    expect(createIntegration().reconcileIntervalMs).toBe(DEFAULT_ISSUE_RECONCILE_INTERVAL_MS);
    vi.stubEnv('MASTRACODE_LINEAR_ISSUE_RECONCILE_INTERVAL_MS', '120000');
    expect(createIntegration().reconcileIntervalMs).toBe(120_000);
  });

  it('defaults the integrations API URL and requires a platform credential', () => {
    vi.stubEnv('MASTRA_INTEGRATIONS_API_URL', '');
    vi.stubEnv('MASTRA_PLATFORM_SECRET_KEY', 'platform-secret');
    expect(new PlatformLinearIntegration().diagnostics()).toMatchObject({
      mode: 'platform',
      endpointHost: 'integrations.mastra.ai',
    });

    vi.stubEnv('MASTRA_PLATFORM_SECRET_KEY', '');
    vi.stubEnv('MASTRA_PLATFORM_ACCESS_TOKEN', 'injected-token');
    expect(() => new PlatformLinearIntegration()).not.toThrow();

    vi.stubEnv('MASTRA_PLATFORM_ACCESS_TOKEN', '');
    expect(() => new PlatformLinearIntegration()).toThrow(/MASTRA_PLATFORM_ACCESS_TOKEN/);
  });
});
