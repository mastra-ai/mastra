import assert from 'node:assert/strict';
import { Agent } from '@mastra/core/agent';
import { AgentController } from '@mastra/core/agent-controller';
import { RequestContext } from '@mastra/core/request-context';
import { InMemoryStore } from '@mastra/core/storage';
import { WORKSPACE_TOOLS } from '@mastra/core/workspace';
import { PlatformFactorySandbox } from '@mastra/platform-workspace';
import { describe, expect, it, onTestFinished, vi } from 'vitest';

import { boardRegistryOf, createBoardRegistry, defineBoard } from '../boards/index.js';
import { createTestBoard, selfReviewWorkBoard, createTriageWorkRegistry } from '../boards/test-utils.js';
import type { GithubIntegration } from '../integrations/github/integration.js';
import { destroyDetachedSessionSandbox } from '../integrations/github/sandbox-release.js';
import { FactoryDispatchError } from '../rules/dispatch-errors.js';
import type { FactoryBindingPreparationInput } from '../rules/dispatcher.js';
import { FactoryStartCoordinator } from '../rules/start-coordinator.js';
import { FactoryTransitionService } from '../rules/transition-service.js';
import { __clearSessionSandboxesForTests } from '../sandbox/session-sandbox.js';
import { createFactoryStorageForTests, createProviderWorkItemForTests } from '../storage/test-utils.js';
import { createWorkspaceFactory } from '../workspace.js';
import { resolveDeploymentModelProviders } from './config.js';
import { prepareFactoryRuleBinding } from './surface.js';

async function seedFactoryWithRepository(options?: {
  defaultModelId?: string;
  modelScope?: 'factory' | 'user' | 'hybrid';
  /** Who set the Factory up; the repository is always connected by `user-1`. */
  createdBy?: string;
}) {
  const seeded = await createFactoryStorageForTests();
  const sourceControl = seeded.sourceControl.forIntegration('github');
  const project = await seeded.projects.create({
    orgId: 'org-1',
    userId: options?.createdBy ?? 'user-1',
    input: { name: 'Mastra' },
  });
  if (options?.defaultModelId || options?.modelScope) {
    await seeded.projects.update({
      orgId: 'org-1',
      id: project.id,
      input: {
        ...(options.defaultModelId ? { defaultModelId: options.defaultModelId } : {}),
        ...(options.modelScope ? { modelScope: options.modelScope } : {}),
      },
    });
  }
  const installation = await sourceControl.installations.upsert({
    orgId: 'org-1',
    connectedByUserId: 'user-1',
    externalId: '123',
  });
  const repository = await sourceControl.repositories.upsert({
    orgId: 'org-1',
    input: { installationId: installation.id, externalId: '456', slug: 'mastra-ai/mastra', defaultBranch: 'main' },
  });
  const connection = await sourceControl.connections.create({
    orgId: 'org-1',
    factoryProjectId: project.id,
    installationId: installation.id,
    createdByUserId: 'user-1',
  });
  const projectRepository = await sourceControl.projectRepositories.link({
    orgId: 'org-1',
    connectionId: connection.id,
    repositoryId: repository.id,
  });
  const github = { id: 'github', sourceControlStorage: sourceControl } as unknown as GithubIntegration;
  return { seeded, sourceControl, project, projectRepository, installation, github };
}

function bindingInput(
  factoryProjectId: string,
  stages = ['triage'],
  { role = 'triage', board, pullRequest = false }: { role?: string; board?: string; pullRequest?: boolean } = {},
): FactoryBindingPreparationInput {
  return {
    record: { id: 'decision-1', orgId: 'org-1', factoryProjectId },
    item: {
      id: 'item-1',
      title: 'Broken login',
      board: board ?? null,
      stages,
      sessions: [],
      externalSource: { integrationId: 'github', type: pullRequest ? 'pull-request' : 'issue' },
      metadata: { repository: 'mastra-ai/mastra' },
      workItem: createProviderWorkItemForTests({
        id: 'item-1',
        title: 'Broken login',
        source: { integrationId: 'github', type: pullRequest ? 'pull-request' : 'issue', externalId: '49' },
        metadata: { githubIssueNumber: 49 },
      }),
    },
    role,
  } as unknown as FactoryBindingPreparationInput;
}

// Work as projects stored before new projects' Work dropped Triage: these tests start its Triage lane.
const boards = createTriageWorkRegistry();
/** Work as a project stored it while Work still had its `review` self-review phase. */
const olderWork = new Map([['work', selfReviewWorkBoard]]);

describe('prepareFactoryRuleBinding', () => {
  it.each(
    [
      { modelScope: 'factory', approvedBy: 'approver-1', sandboxUserId: 'approver-1', restartBy: 'approver-1' },
      { modelScope: 'factory', approvedBy: 'approver-1', sandboxUserId: 'approver-1', restartBy: 'approver-2' },
      { modelScope: 'factory', approvedBy: 'approver-1', sandboxUserId: 'approver-1', restartBy: null },
      { modelScope: 'factory', approvedBy: undefined, sandboxUserId: null, restartBy: null },
      { modelScope: 'factory', approvedBy: 'agent:session:requester-1', sandboxUserId: null, restartBy: null },
      { modelScope: 'user', approvedBy: 'approver-1', sandboxUserId: 'approver-1', restartBy: 'approver-1' },
      { modelScope: 'user', approvedBy: 'approver-1', sandboxUserId: 'approver-1', restartBy: 'approver-2' },
      { modelScope: 'user', approvedBy: 'approver-1', sandboxUserId: 'approver-1', restartBy: null },
      { modelScope: 'user', approvedBy: undefined, sandboxUserId: null, restartBy: null },
      { modelScope: 'user', approvedBy: 'agent:session:requester-1', sandboxUserId: null, restartBy: null },
    ].flatMap(test => [
      { ...test, provider: 'platform', mode: 'vault', cold: false },
      ...(test.approvedBy === 'approver-1'
        ? ['token', 'legacy-token', 'vault'].flatMap(mode =>
            [false, true]
              .filter(cold => mode !== 'vault' || cold)
              .map(cold => ({ ...test, provider: 'platform', mode, cold })),
          )
        : []),
      ...(test.approvedBy === 'approver-1'
        ? ['local', 'docker', 'e2b'].map(provider => ({ ...test, provider, mode: 'token', cold: false }))
        : []),
    ]),
  )(
    'persists the vault actor for a $provider $mode $modelScope card started by $approvedBy then $restartBy (cold: $cold)',
    async ({ modelScope, approvedBy, sandboxUserId, restartBy, provider, mode, cold }) => {
      const { seeded, sourceControl, project } = await seedFactoryWithRepository({
        modelScope,
        defaultModelId: 'mastra/anthropic/claude-opus-5',
      });
      await seeded.credentials.setCredential({ orgId: project.orgId }, 'anthropic', {
        type: 'api_key',
        key: 'test-org-key',
      });
      const { item } = await seeded.workItems.upsert({
        orgId: project.orgId,
        userId: 'requester-1',
        factoryProjectId: project.id,
        input: {
          board: 'work',
          title: 'Run with a credential vault',
          stages: ['triage'],
          sessions: {},
          metadata: { repository: 'mastra-ai/mastra' },
        },
      });
      const controller = new AgentController({
        id: 'code',
        storage: new InMemoryStore(),
        modes: [
          {
            id: 'build',
            name: 'Build',
            agent: new Agent({
              id: 'work',
              name: 'Work',
              instructions: 'Work on the card.',
              model: 'mastra/anthropic/claude-opus-5',
            }),
          },
        ],
      });
      await controller.init();
      let coordinator = new FactoryStartCoordinator(
        controller,
        seeded.workItems,
        undefined,
        sourceControl,
        undefined,
        undefined,
        undefined,
        provider,
      );
      const input = { ...bindingInput(project.id), item };
      if (approvedBy) (input.record as { approvedBy?: string }).approvedBy = approvedBy;
      await prepareFactoryRuleBinding(sourceControl, coordinator, seeded.projects, boards, input, undefined, {
        workItems: seeded.workItems,
        modelCredentials: seeded.credentials,
        customProviders: seeded.customProviders,
        deploymentModelProviders: resolveDeploymentModelProviders(undefined),
      });
      const updated = await seeded.workItems.get({ orgId: project.orgId, id: item.id });
      const sessionId = updated?.sessions.triage?.sessionId;
      assert(sessionId);
      // Read back from storage, not the coordinator's live request: a delayed worker must see the same actor.
      const storedSession = await sourceControl.sessions.getBySessionId(sessionId);
      expect(storedSession).toMatchObject({
        userId:
          modelScope === 'factory'
            ? `factory-project:${project.id}`
            : approvedBy === 'approver-1'
              ? 'approver-1'
              : 'user-1',
        sandboxUserId,
      });
      assert(storedSession);
      if (provider !== 'platform') {
        await sourceControl.sessions.setSandbox({
          id: storedSession.id,
          sandboxId: 'existing-token-vm',
          sandboxWorkdir: '/workspace',
        });
        await sourceControl.sessions.markMaterialized({ id: storedSession.id });
        const before = await sourceControl.sessions.getBySessionId(sessionId);
        const restartInput = {
          ...input,
          record: { ...input.record, id: 'decision-2', approvedBy: restartBy },
          item: (await seeded.workItems.get({ orgId: project.orgId, id: item.id }))!,
        };
        await prepareFactoryRuleBinding(sourceControl, coordinator, seeded.projects, boards, restartInput, undefined, {
          workItems: seeded.workItems,
          modelCredentials: seeded.credentials,
          customProviders: seeded.customProviders,
          deploymentModelProviders: resolveDeploymentModelProviders(undefined),
        });
        expect((await seeded.workItems.get({ orgId: project.orgId, id: item.id }))?.sessions.triage?.sessionId).toBe(
          sessionId,
        );
        expect(await sourceControl.sessions.getBySessionId(sessionId)).toMatchObject({
          sandboxId: 'existing-token-vm',
          sandboxUserId,
          branch: before!.branch,
          originThreadId: before!.originThreadId,
        });
        return;
      }
      vi.stubEnv('MASTRA_WORKSPACE_PROXY_URL', 'https://proxy.test');
      vi.stubGlobal('fetch', async (url: string | URL | Request) => {
        expect(String(url)).toBe('https://api.github.com/repos/mastra-ai/mastra/commits/HEAD');
        return new Response('a'.repeat(40));
      });
      onTestFinished(() => {
        vi.unstubAllGlobals();
        vi.unstubAllEnvs();
        __clearSessionSandboxesForTests();
      });
      const requests: { path: string; actor: string | null; body: string }[] = [];
      const execs: { command: string; env: Record<string, string> }[] = [];
      const sandbox = new PlatformFactorySandbox({
        accessToken: 'test-platform-token',
        projectId: 'platform-project',
        environmentId: 'platform-environment',
        // A deployment-wide identity must not become an automation run's vault actor.
        actingUserId: 'deployment-owner',
        fetch: async (url, init) => {
          const path = new URL(String(url)).pathname;
          const actor = new Headers(init?.headers).get('x-acting-user-id');
          requests.push({ path, actor, body: String(init?.body ?? '') });
          if (actor !== 'approver-1' && actor !== 'approver-2') {
            return Response.json({ error: 'vault_user_not_member' }, { status: 403 });
          }
          if (path.endsWith('/exec-lease')) {
            return Response.json({
              provider: 'e2b',
              sandboxId: 'vault-vm',
              providerResourceId: 'e2b-vm',
              jwt: 'lease-for-approver',
              wsEndpoint: 'https://49983-vault-vm.e2b.app',
              subprotocol: 'e2b-access-token',
              expiresAt: '2030-01-01T00:00:00.000Z',
            });
          }
          return Response.json({
            id: `vault-vm-${actor}`,
            ...(mode === 'legacy-token' ? {} : { vault: mode === 'vault' }),
            createdAt: '2026-11-24T00:00:00.000Z',
          });
        },
        e2bExecRunner: async (_lease, options) => {
          execs.push({ command: options.command, env: options.env ?? {} });
          return {
            exitCode: 0,
            stdout: '/workspace\n',
            stderr: '',
            truncated: false,
            timedOut: false,
          };
        },
      });
      // Resolve afresh from durable storage, as a delayed worker does, with the synthetic session owner.
      const requestContext = new RequestContext();
      requestContext.set('user', { organizationId: project.orgId, workosId: storedSession.userId });
      requestContext.set('controller', { sessionId, getState: () => ({}), setState: async () => {} });
      const resolveWorkspace = () =>
        createWorkspaceFactory({
          sandbox,
          sourceControls: [
            {
              id: 'github',
              storage: sourceControl,
              versionControl: {
                getRepositoryAccess: async () => ({
                  cloneUrl: 'https://github.com/mastra-ai/mastra.git',
                  authorization: { token: 'repo-access-token', username: 'x-access-token' },
                }),
                getRepositoriesAccess: async () => [],
              },
            },
          ],
          projects: seeded.projects,
          workItems: seeded.workItems,
        })({ requestContext });
      let workspace = await resolveWorkspace();
      assert(workspace?.sandbox);
      const invoke = async () => {
        assert(workspace?.sandbox);
        await workspace.getToolsConfig()!.hooks!.beforeToolCall!({
          toolName: 'execute_command',
          workspaceToolName: WORKSPACE_TOOLS.SANDBOX.EXECUTE_COMMAND,
          input: { command: 'pwd' },
          context: { requestContext },
        } as never);
        return workspace.sandbox!.executeCommand('pwd');
      };
      if (!sandboxUserId) {
        await expect(invoke()).rejects.toThrow('vault_user_not_member');
        expect(requests.every(request => request.actor === null)).toBe(true);
        // Even bypassing Factory's guard, the provider must not borrow the deployment identity.
        await expect(workspace.sandbox.start()).rejects.toThrow('vault_user_not_member');
        expect(requests.length).toBeGreaterThan(0);
        expect(requests.every(request => request.actor === null)).toBe(true);
        // A legacy vault VM without an authenticated actor also refuses automation -> automation.
        await sourceControl.sessions.setSandbox({
          id: storedSession.id,
          sandboxId: 'unattributed-vm',
          sandboxWorkdir: '/workspace',
          sandboxCredentialMode: 'vault',
        });
        __clearSessionSandboxesForTests();
        await expect(
          prepareFactoryRuleBinding(sourceControl, coordinator, seeded.projects, boards, input, undefined, {
            workItems: seeded.workItems,
            modelCredentials: seeded.credentials,
            customProviders: seeded.customProviders,
            deploymentModelProviders: resolveDeploymentModelProviders(undefined),
          }),
        ).rejects.toMatchObject({ code: 'sandbox_vault_owner_required' });
        return;
      }
      await expect(invoke()).resolves.toMatchObject({ success: true, exitCode: 0 });
      expect(requests.some(request => request.path.endsWith('/sandbox'))).toBe(true);
      expect(requests.some(request => request.path.endsWith('/exec-lease'))).toBe(true);
      expect(requests.every(request => request.actor === sandboxUserId)).toBe(true);
      expect(execs.length).toBeGreaterThan(0);
      if (mode === 'vault') {
        // The VM's own env never carries it. (Template build envs go to the platform's image builder, not the VM.)
        const vmEnvs = requests.flatMap(request =>
          request.body.startsWith('{')
            ? [JSON.stringify((JSON.parse(request.body) as { env?: unknown }).env ?? {})]
            : [],
        );
        expect(vmEnvs.filter(env => env.includes('repo-access-token'))).toEqual([]);
        expect(execs.filter(exec => JSON.stringify(exec).includes('repo-access-token'))).toEqual([]);
      } else {
        // A token VM does get the repository credential, so the vault check above is not vacuous.
        expect(
          execs.some(
            exec =>
              JSON.stringify(exec).includes('repo-access-token') ||
              JSON.stringify(exec).includes(Buffer.from('x-access-token:repo-access-token').toString('base64')),
          ),
        ).toBe(true);
      }
      const reloaded = await sourceControl.sessions.getBySessionId(sessionId);
      assert(reloaded?.sandboxId);
      expect(reloaded.sandboxCredentialMode).toBe(mode === 'vault' ? 'vault' : 'token');
      requestContext.set('user', { organizationId: project.orgId, workosId: 'requester-1' });
      if (mode === 'vault') await expect(invoke()).rejects.toThrow('credential vault');
      else await expect(invoke()).resolves.toMatchObject({ exitCode: 0 });
      requestContext.set('user', { organizationId: project.orgId, workosId: storedSession.userId });
      __clearSessionSandboxesForTests();
      workspace = await resolveWorkspace();
      await expect(invoke()).resolves.toMatchObject({ success: true, exitCode: 0 });
      expect(requests.filter(request => request.path.endsWith('/exec-lease'))).toHaveLength(2);
      expect(requests.every(request => request.actor === sandboxUserId)).toBe(true);

      if (mode === 'legacy-token') {
        await sourceControl.sessions.setSandbox({ id: reloaded.id, sandboxId: null });
        await sourceControl.sessions.setSandbox({ id: reloaded.id, sandboxId: reloaded.sandboxId });
      }
      if (cold) __clearSessionSandboxesForTests();
      coordinator = new FactoryStartCoordinator(
        controller,
        seeded.workItems,
        undefined,
        sourceControl,
        undefined,
        undefined,
        undefined,
        provider,
        sandbox,
      );
      const restartInput = {
        ...input,
        record: { ...input.record, id: 'decision-2', approvedBy: restartBy },
        item: (await seeded.workItems.get({ orgId: project.orgId, id: item.id }))!,
      };
      const restart = () =>
        prepareFactoryRuleBinding(sourceControl, coordinator, seeded.projects, boards, restartInput, undefined, {
          workItems: seeded.workItems,
          modelCredentials: seeded.credentials,
          customProviders: seeded.customProviders,
          deploymentModelProviders: resolveDeploymentModelProviders(undefined),
        });
      const beforeRestart = requests.length;
      if (mode === 'vault' && restartBy !== approvedBy) {
        await expect(restart()).rejects.toMatchObject({
          code: 'sandbox_vault_owner_required',
          message: expect.stringContaining("this card's sandbox acts as approver-1"),
        });
      } else {
        await restart();
      }
      expect((await seeded.workItems.get({ orgId: project.orgId, id: item.id }))?.sessions.triage?.sessionId).toBe(
        sessionId,
      );
      expect(await sourceControl.sessions.getBySessionId(sessionId)).toMatchObject({
        sandboxUserId,
        sandboxId: reloaded.sandboxId,
        branch: reloaded.branch,
        originThreadId: reloaded.originThreadId,
      });
      expect(
        requests.slice(beforeRestart).every(request => request.path.endsWith(`/sandbox/${reloaded.sandboxId}`)),
      ).toBe(true);
      __clearSessionSandboxesForTests();
      await destroyDetachedSessionSandbox({ session: reloaded, sandbox });
      expect(requests.at(-1)).toMatchObject({
        path: expect.stringContaining('/sandbox/vault-vm'),
        actor: sandboxUserId,
      });
    },
  );
  it.each(['factory', 'hybrid'] as const)(
    'blocks a direct Anthropic PR review in %s scope after its org key is removed, then starts it on Gateway',
    async modelScope => {
      vi.stubEnv('MASTRA_GATEWAY_API_KEY', 'test-deployment-key');
      onTestFinished(() => vi.unstubAllEnvs());
      const directModelId = 'anthropic/claude-opus-5.5';
      const gatewayModelId = `mastra/${directModelId}`;
      const { seeded, sourceControl, project, projectRepository } = await seedFactoryWithRepository({
        modelScope,
        defaultModelId: directModelId,
      });
      const org = { orgId: project.orgId };
      await seeded.credentials.setCredential(org, 'anthropic', { type: 'api_key', key: 'test-org-key' });
      await seeded.credentials.removeCredential(org, 'anthropic');
      const { item } = await seeded.workItems.upsert({
        ...org,
        userId: 'user-1',
        factoryProjectId: project.id,
        input: {
          board: 'work',
          title: 'Review PR #49',
          externalSource: { integrationId: 'github', type: 'pull-request', externalId: '49' },
          stages: ['pr-review'],
          sessions: {},
          metadata: { repository: 'mastra-ai/mastra', githubPullRequestNumber: 49 },
        },
      });
      const controller = new AgentController({
        id: 'code',
        storage: new InMemoryStore(),
        modes: [
          {
            id: 'build',
            name: 'Build',
            agent: new Agent({
              id: 'review',
              name: 'Review',
              instructions: 'Review pull requests.',
              model: directModelId,
            }),
          },
        ],
      });
      await controller.init();
      const coordinator = new FactoryStartCoordinator(controller, seeded.workItems, undefined, sourceControl);
      const startReview = () =>
        prepareFactoryRuleBinding(
          sourceControl,
          coordinator,
          seeded.projects,
          boards,
          { ...bindingInput(project.id, ['pr-review'], { role: 'review' }), item },
          undefined,
          {
            workItems: seeded.workItems,
            modelCredentials: seeded.credentials,
            customProviders: seeded.customProviders,
            deploymentModelProviders: resolveDeploymentModelProviders(undefined),
          },
        );

      await expect(startReview()).rejects.toMatchObject({ code: 'factory_org_key_missing' });
      await expect(
        sourceControl.sessions.listByProjectRepository({ projectRepositoryId: projectRepository.id }),
      ).resolves.toEqual([]);

      await seeded.projects.update({ ...org, id: project.id, input: { defaultModelId: gatewayModelId } });
      await startReview();

      const updated = await seeded.workItems.get({ ...org, id: item.id });
      const sessionId = updated?.sessions.review?.sessionId;
      assert(sessionId, 'Expected a review session on the card');
      const session = await controller.getSession(sessionId);
      expect(session?.model.get()).toBe(gatewayModelId);
    },
  );

  it("starts the run on the factory's default model", async () => {
    const { seeded, project, github } = await seedFactoryWithRepository({
      defaultModelId: 'anthropic/claude-opus-5',
    });
    const prepare = vi.fn(async () => ({}) as never);

    await prepareFactoryRuleBinding(
      github,
      { prepare } as unknown as FactoryStartCoordinator,
      seeded.projects,
      boards,
      bindingInput(project.id),
    );

    expect(prepare).toHaveBeenCalledWith(
      expect.objectContaining({
        modelScope: 'factory',
        defaultModelId: 'anthropic/claude-opus-5',
        destinationStage: 'triage',
      }),
    );
  });

  it('leaves the model unset when the factory has no default', async () => {
    const { seeded, project, github } = await seedFactoryWithRepository();
    const prepare = vi.fn(async () => ({}) as never);

    await prepareFactoryRuleBinding(
      github,
      { prepare } as unknown as FactoryStartCoordinator,
      seeded.projects,
      boards,
      bindingInput(project.id),
    );

    expect(prepare).toHaveBeenCalledWith(expect.objectContaining({ defaultModelId: undefined }));
  });

  it('forwards user scope without a Factory model fallback', async () => {
    const { seeded, project, github } = await seedFactoryWithRepository({
      defaultModelId: 'anthropic/claude-opus-5',
      modelScope: 'user',
    });
    const prepare = vi.fn(async () => ({}) as never);

    await prepareFactoryRuleBinding(
      github,
      { prepare } as unknown as FactoryStartCoordinator,
      seeded.projects,
      boards,
      bindingInput(project.id),
    );

    expect(prepare).toHaveBeenCalledWith(expect.objectContaining({ modelScope: 'user', defaultModelId: undefined }));
  });

  it('refuses to start a run when the project policy is unavailable', async () => {
    const { seeded, sourceControl, project, github } = await seedFactoryWithRepository();
    const prepare = vi.fn(async () => ({}) as never);
    vi.spyOn(seeded.projects, 'getById').mockResolvedValueOnce(null);
    const createSession = vi.spyOn(sourceControl.sessions, 'create');

    await expect(
      prepareFactoryRuleBinding(
        github,
        { prepare } as unknown as FactoryStartCoordinator,
        seeded.projects,
        boards,
        bindingInput(project.id),
      ),
    ).rejects.toMatchObject({ code: 'session_unavailable', message: expect.stringContaining('policy is unavailable') });
    expect(prepare).not.toHaveBeenCalled();
    expect(createSession).not.toHaveBeenCalled();
  });

  it('creates the source-control session the coordinator requires', async () => {
    const { seeded, sourceControl, project, github } = await seedFactoryWithRepository();
    const prepare = vi.fn(async () => ({}) as never);

    await prepareFactoryRuleBinding(
      github,
      { prepare } as unknown as FactoryStartCoordinator,
      seeded.projects,
      boards,
      bindingInput(project.id),
    );

    const { sessionId, userId } = prepare.mock.calls[0]![0] as unknown as { sessionId: string; userId: string };
    // Nobody started this run, so the session is the Factory's own.
    expect(userId).toBe(`factory-project:${project.id}`);
    await expect(sourceControl.sessions.getBySessionId(sessionId)).resolves.toEqual(
      expect.objectContaining({ branch: 'factory/issue-49-item1', baseBranch: 'main', userId }),
    );
  });

  it("files the session under the card's repository, not the environment's first link", async () => {
    const { seeded, sourceControl, project, projectRepository, github } = await seedFactoryWithRepository();
    const installation = await sourceControl.installations.upsert({
      orgId: 'org-1',
      connectedByUserId: 'user-1',
      externalId: '123',
    });
    const otherRepository = await sourceControl.repositories.upsert({
      orgId: 'org-1',
      input: { installationId: installation.id, externalId: '789', slug: 'mastra-ai/other', defaultBranch: 'dev' },
    });
    const otherLink = await sourceControl.projectRepositories.link({
      orgId: 'org-1',
      connectionId: projectRepository.connectionId,
      repositoryId: otherRepository.id,
    });
    const prepare = vi.fn(async () => ({}) as never);
    const input = bindingInput(project.id);
    input.item.metadata = { githubIssueNumber: 49, repository: 'mastra-ai/other' };

    await prepareFactoryRuleBinding(
      github,
      { prepare } as unknown as FactoryStartCoordinator,
      seeded.projects,
      boards,
      input,
    );

    const { sessionId } = prepare.mock.calls[0]![0] as unknown as { sessionId: string };
    await expect(sourceControl.sessions.getBySessionId(sessionId)).resolves.toEqual(
      expect.objectContaining({ projectRepositoryId: otherLink.id, baseBranch: 'dev' }),
    );
  });

  it('stamps the factory on the session it creates', async () => {
    const { seeded, sourceControl, project, github } = await seedFactoryWithRepository();
    const prepare = vi.fn(async () => ({}) as never);

    await prepareFactoryRuleBinding(
      github,
      { prepare } as unknown as FactoryStartCoordinator,
      seeded.projects,
      boards,
      bindingInput(project.id),
    );

    const { sessionId } = prepare.mock.calls[0]![0] as unknown as { sessionId: string };
    await expect(sourceControl.sessions.getBySessionId(sessionId)).resolves.toEqual(
      expect.objectContaining({ factoryProjectId: project.id }),
    );
  });

  describe('who owns a new phase session', () => {
    type Seed = Awaited<ReturnType<typeof seedFactoryWithRepository>>;

    function start(seed: Seed, approvedBy: string | undefined) {
      const prepare = vi.fn(async () => ({}) as never);
      const input = bindingInput(seed.project.id);
      if (approvedBy) (input.record as { approvedBy?: string | null }).approvedBy = approvedBy;
      const started = prepareFactoryRuleBinding(
        seed.github,
        { prepare } as unknown as FactoryStartCoordinator,
        seed.seeded.projects,
        boards,
        input,
        undefined,
        {
          workItems: seed.seeded.workItems,
          modelCredentials: seed.seeded.credentials,
          customProviders: seed.seeded.customProviders,
        },
      );
      return { prepare, started };
    }

    async function ownerOfPreparedSession(seed: Seed, approvedBy: string | undefined) {
      const { prepare, started } = start(seed, approvedBy);
      await started;
      const { sessionId, userId } = prepare.mock.calls[0]![0] as unknown as { sessionId: string; userId: string };
      const row = await seed.sourceControl.sessions.getBySessionId(sessionId);
      expect(row?.userId).toBe(userId);
      return userId;
    }

    async function sessionOf(seed: Seed, userId: string) {
      return seed.sourceControl.sessions.create({
        sessionId: crypto.randomUUID(),
        projectRepositoryId: seed.projectRepository.id,
        factoryProjectId: seed.project.id,
        orgId: 'org-1',
        userId,
        branch: `sessions/${userId}`,
        baseBranch: 'main',
        visibility: 'org',
      });
    }

    function addOrganizationKey(seed: Seed) {
      return seed.seeded.credentials.setCredential({ orgId: 'org-1' }, 'openai', { type: 'api_key', key: 'sk-org' });
    }

    /** A phase run of a card `requester-1` asked for, whose agent then moves the card on. */
    async function phaseRunOf(seed: Seed) {
      const triage = await sessionOf(seed, 'requester-1');
      const { binding } = await seed.seeded.workItems.prepareRunStart({
        orgId: 'org-1',
        userId: 'requester-1',
        factoryProjectId: seed.project.id,
        workItem: {
          input: {
            board: 'work',
            externalSource: { integrationId: 'github', type: 'issue', externalId: '49' },
            title: 'Broken login',
            stages: ['triage'],
            sessions: {},
            metadata: {},
          },
        },
        role: 'triage',
        session: { sessionId: triage.sessionId, branch: triage.branch, threadId: triage.sessionId },
        resourceId: triage.sessionId,
        kickoffKey: 'kickoff-1',
        kickoffMessage: null,
      });
      return binding;
    }

    // Whoever moves the card, its phases run on the Factory's model and the organization's keys.
    describe.each(['factory', 'hybrid'] as const)('in a Factory on %s credentials', modelScope => {
      async function seedWithKey() {
        const seed = await seedFactoryWithRepository({
          createdBy: 'factory-creator',
          modelScope,
          defaultModelId: 'openai/gpt-5.5',
        });
        await addOrganizationKey(seed);
        return { seed, factory: `factory-project:${seed.project.id}` };
      }

      it('runs the phase as the Factory, on its model, when a person moves or approves the card', async () => {
        const { seed, factory } = await seedWithKey();
        const { prepare, started } = start(seed, 'approver-1');

        await started;

        expect(prepare).toHaveBeenCalledWith(
          expect.objectContaining({
            userId: factory,
            // The person stays the one who started it.
            startedBy: { type: 'human', id: 'approver-1' },
            modelScope: 'factory',
            defaultModelId: 'openai/gpt-5.5',
          }),
        );
        const { sessionId } = prepare.mock.calls[0]![0] as unknown as { sessionId: string };
        expect(await seed.sourceControl.sessions.getBySessionId(sessionId)).toMatchObject({ userId: factory });
      });

      it("runs the phase as the Factory when a person's own session moves the card", async () => {
        const { seed, factory } = await seedWithKey();
        const chat = await sessionOf(seed, 'requester-1');
        const { prepare, started } = start(seed, `agent:session:${chat.sessionId}`);

        await started;

        expect(prepare).toHaveBeenCalledWith(
          expect.objectContaining({
            userId: factory,
            // An agent's move is an agent's, never a person's.
            startedBy: { type: 'agent', bindingId: `session:${chat.sessionId}`, role: 'session' },
          }),
        );
      });

      it('runs the next phase as the Factory when the agent of an earlier phase moves the card', async () => {
        const { seed, factory } = await seedWithKey();
        const binding = await phaseRunOf(seed);
        const { prepare, started } = start(seed, `agent:${binding.id}`);

        await started;

        expect(prepare).toHaveBeenCalledWith(
          expect.objectContaining({
            userId: factory,
            startedBy: { type: 'agent', bindingId: binding.id, role: 'triage' },
          }),
        );
      });

      // A card a webhook filed, or one an automatic phase picked up.
      it('runs the phase as the Factory when nobody is behind the move', async () => {
        const { seed, factory } = await seedWithKey();

        await expect(ownerOfPreparedSession(seed, undefined)).resolves.toBe(factory);
      });

      it('starts the phase as the Factory when the organization runs on its own provider and stores no key', async () => {
        const seed = await seedFactoryWithRepository({ modelScope });
        await seed.seeded.customProviders.create({
          owner: { orgId: 'org-1' },
          createdBy: 'factory-creator',
          input: {
            providerId: 'acme',
            name: 'Acme',
            url: 'https://llm.acme.dev/v1',
            apiKey: 'sk-acme',
            models: ['fast-1'],
          },
        });

        await expect(ownerOfPreparedSession(seed, 'approver-1')).resolves.toBe(`factory-project:${seed.project.id}`);
      });

      it("does not count another organization's provider as this one's", async () => {
        const seed = await seedFactoryWithRepository({ modelScope });
        await seed.seeded.customProviders.create({
          owner: { orgId: 'org-elsewhere' },
          createdBy: 'someone-elsewhere',
          input: {
            providerId: 'acme',
            name: 'Acme',
            url: 'https://llm.acme.dev/v1',
            apiKey: 'sk-acme',
            models: ['fast-1'],
          },
        });
        const { prepare, started } = start(seed, 'approver-1');

        await expect(started).rejects.toMatchObject({ code: 'factory_org_key_missing' });
        expect(prepare).not.toHaveBeenCalled();
      });

      it("does not count a member's personal provider as the organization's", async () => {
        const seed = await seedFactoryWithRepository({ modelScope });
        await seed.seeded.customProviders.create({
          owner: { orgId: 'org-1', userId: 'approver-1' },
          createdBy: 'approver-1',
          input: {
            providerId: 'acme',
            name: 'Acme',
            url: 'https://llm.acme.dev/v1',
            apiKey: 'sk-acme',
            models: ['fast-1'],
          },
        });
        const { prepare, started } = start(seed, 'approver-1');

        await expect(started).rejects.toMatchObject({ code: 'factory_org_key_missing' });
        expect(prepare).not.toHaveBeenCalled();
      });

      it('does not count an endpoint a hosted Factory refuses to call', async () => {
        vi.stubEnv('MASTRA_DEPLOYMENT_ID', 'deploy-1');
        try {
          const seed = await seedFactoryWithRepository({ modelScope });
          await seed.seeded.customProviders.create({
            owner: { orgId: 'org-1' },
            createdBy: 'factory-creator',
            input: {
              providerId: 'acme',
              name: 'Acme',
              url: 'http://10.0.0.5/v1',
              apiKey: 'sk-acme',
              models: ['fast-1'],
            },
          });
          const { prepare, started } = start(seed, 'approver-1');

          await expect(started).rejects.toMatchObject({ code: 'factory_org_key_missing' });
          expect(prepare).not.toHaveBeenCalled();
        } finally {
          vi.unstubAllEnvs();
        }
      });

      it.each([
        ['a person moved the card', 'approver-1'],
        ['nobody is behind the move', undefined],
      ])(
        'says to add an organization key instead of starting a run that cannot reach a model, when %s',
        async (_who, approvedBy) => {
          const seed = await seedFactoryWithRepository({ createdBy: 'factory-creator', modelScope });
          // Personal keys, the mover's included, are not the Factory's to spend.
          for (const userId of ['factory-creator', 'approver-1']) {
            await seed.seeded.credentials.setCredential({ orgId: 'org-1', userId }, 'openai', {
              type: 'api_key',
              key: 'sk-personal',
            });
          }
          const createSession = vi.spyOn(seed.sourceControl.sessions, 'create');
          const { prepare, started } = start(seed, approvedBy);

          const error = await started.catch((caught: unknown) => caught);

          expect(error).toBeInstanceOf(FactoryDispatchError);
          expect(error).toMatchObject({
            code: 'factory_org_key_missing',
            message: expect.stringContaining('Add an organization key'),
          });
          expect(prepare).not.toHaveBeenCalled();
          expect(createSession).not.toHaveBeenCalled();
        },
      );
    });

    // A Factory on personal credentials has no keys of its own, so a person has to own the run.
    describe('in a Factory on personal credentials', () => {
      const seedPersonal = (createdBy = 'factory-creator') =>
        seedFactoryWithRepository({ createdBy, modelScope: 'user' });

      it('runs the phase for the person who moved or approved the card', async () => {
        const seed = await seedPersonal();
        const { prepare, started } = start(seed, 'approver-1');

        await started;

        expect(prepare).toHaveBeenCalledWith(expect.objectContaining({ userId: 'approver-1', modelScope: 'user' }));
      });

      it("runs the phase for the person whose own session's agent moved the card", async () => {
        const seed = await seedPersonal();
        const chat = await sessionOf(seed, 'requester-1');

        await expect(ownerOfPreparedSession(seed, `agent:session:${chat.sessionId}`)).resolves.toBe('requester-1');
      });

      // The triage agent of a card a teammate asked for moves it on to Planning.
      it("runs the next phase for the person whose phase session's agent moved the card", async () => {
        const seed = await seedPersonal();
        const binding = await phaseRunOf(seed);

        const { prepare, started } = start(seed, `agent:${binding.id}`);

        await started;

        expect(prepare).toHaveBeenCalledWith(
          expect.objectContaining({
            userId: 'requester-1',
            startedBy: { type: 'agent', bindingId: binding.id, role: 'triage' },
          }),
        );
      });

      it('runs the phase for whoever set the Factory up when nobody is behind the move', async () => {
        const seed = await seedPersonal();

        await expect(ownerOfPreparedSession(seed, undefined)).resolves.toBe('factory-creator');
        const second = await seedPersonal();
        await expect(ownerOfPreparedSession(second, 'agent:binding-that-is-gone')).resolves.toBe('factory-creator');
      });

      it('falls back to whoever connected the repository only when the Factory names no person', async () => {
        const seed = await seedPersonal('system');

        await expect(ownerOfPreparedSession(seed, undefined)).resolves.toBe('user-1');
      });
    });
  });

  it('reuses the role session the work item already holds instead of minting a replacement', async () => {
    const { seeded, sourceControl, project, projectRepository, github } = await seedFactoryWithRepository();
    const existing = await sourceControl.sessions.create({
      sessionId: 'sess-existing',
      projectRepositoryId: projectRepository.id,
      orgId: 'org-1',
      userId: 'original-owner',
      branch: 'factory/issue-49',
      baseBranch: 'main',
      visibility: 'org',
    });
    const prepare = vi.fn(async () => ({}) as never);
    const input = bindingInput(project.id);
    (input.item as { sessions: unknown }).sessions = {
      triage: {
        sessionId: existing.sessionId,
        branch: existing.branch,
        threadId: 'thread-existing',
        startedBy: 'original-owner',
      },
    };
    (input.record as { approvedBy?: string | null }).approvedBy = 'approver-1';

    await prepareFactoryRuleBinding(
      github,
      { prepare } as unknown as FactoryStartCoordinator,
      seeded.projects,
      boards,
      input,
    );

    const { sessionId, userId } = prepare.mock.calls[0]![0] as unknown as { sessionId: string; userId: string };
    expect(sessionId).toBe(existing.sessionId);
    expect(userId).toBe('original-owner');
    await expect(
      sourceControl.sessions.listByProjectRepository({ projectRepositoryId: projectRepository.id }),
    ).resolves.toHaveLength(1);
  });

  describe('on an issue card that carries pull requests', () => {
    function withPullRequests(
      input: FactoryBindingPreparationInput,
      numbers: number[],
      openPullRequestNumber?: number,
    ) {
      const [issue] = input.item.workItem.sources;
      input.item.workItem.sources = [
        issue!,
        ...numbers.map((number, index) => ({
          ...issue!,
          id: `source-pr-${number}`,
          sourceType: 'pull-request',
          externalId: `pull-request:github:456:pull-request:${number}`,
          state: 'open',
          metadata: { githubPullRequestNumber: number, state: 'open' },
          createdAt: new Date(index + 1),
        })),
      ];
      if (openPullRequestNumber !== undefined) input.item.metadata = { ...input.item.metadata, openPullRequestNumber };
      return input;
    }

    async function seatedBuilder() {
      const setup = await seedFactoryWithRepository();
      const builder = await setup.sourceControl.sessions.create({
        sessionId: 'sess-builder',
        projectRepositoryId: setup.projectRepository.id,
        orgId: 'org-1',
        userId: 'user-1',
        branch: 'factory/issue-49-item1',
        baseBranch: 'main',
        visibility: 'org',
      });
      return { ...setup, builder };
    }

    async function prepared(
      setup: Awaited<ReturnType<typeof seatedBuilder>>,
      input: FactoryBindingPreparationInput,
      registry: typeof boards = boards,
    ) {
      const prepare = vi.fn(async () => ({}) as never);
      await prepareFactoryRuleBinding(
        setup.github,
        { prepare } as unknown as FactoryStartCoordinator,
        setup.seeded.projects,
        registry,
        input,
      );
      const { sessionId } = prepare.mock.calls[0]![0] as unknown as { sessionId: string };
      return (await setup.sourceControl.sessions.getBySessionId(sessionId))!;
    }

    const seat = (sessionId: string, branch: string) => ({
      sessionId,
      branch,
      threadId: `thread-${sessionId}`,
      startedBy: 'user-1',
    });

    it("reviews the pull request on its own branch, never in the builder's session", async () => {
      const setup = await seatedBuilder();
      const input = withPullRequests(
        bindingInput(setup.project.id, ['pr-review'], { role: 'review', board: 'work' }),
        [34],
      );
      (input.item as { sessions: unknown }).sessions = {
        work: seat(setup.builder.sessionId, setup.builder.branch),
        // Self-review reviewed the builder's branch in this seat before the pull request arrived.
        review: seat(setup.builder.sessionId, setup.builder.branch),
      };

      const session = await prepared(setup, input);

      expect(session.sessionId).not.toBe(setup.builder.sessionId);
      expect(session.branch).toBe('factory/pr-34-item1');
    });

    it("keeps self-review on the builder's branch in an older project's Work", async () => {
      const setup = await seatedBuilder();
      const input = withPullRequests(
        bindingInput(setup.project.id, ['review'], { role: 'review', board: 'work' }),
        [34],
      );

      const session = await prepared(setup, input, olderWork);

      expect(session.branch).toBe('factory/issue-49-item1');
    });

    it('moves the reviewer to the next pull request when a second one is the open one', async () => {
      const setup = await seatedBuilder();
      const first = await setup.sourceControl.sessions.create({
        sessionId: 'sess-review-34',
        projectRepositoryId: setup.projectRepository.id,
        orgId: 'org-1',
        userId: 'user-1',
        branch: 'factory/pr-34-item1',
        baseBranch: 'main',
        visibility: 'org',
      });
      const input = withPullRequests(
        bindingInput(setup.project.id, ['pr-review'], { role: 'review', board: 'work' }),
        [34, 35],
        35,
      );
      (input.item as { sessions: unknown }).sessions = { review: seat(first.sessionId, first.branch) };

      const session = await prepared(setup, input);

      expect(session.sessionId).not.toBe(first.sessionId);
      expect(session.branch).toBe('factory/pr-35-item1');
    });
  });

  async function planOwnedSession(branch = 'factory/issue-49') {
    // On personal credentials, where a fresh session belongs to whoever approved the move.
    const setup = await seedFactoryWithRepository({ modelScope: 'user' });
    const planSession = await setup.sourceControl.sessions.create({
      sessionId: 'sess-plan',
      projectRepositoryId: setup.projectRepository.id,
      orgId: 'org-1',
      userId: 'plan-owner',
      branch,
      baseBranch: 'main',
      visibility: 'org',
    });
    return { ...setup, planSession };
  }

  function withPlanSession(input: FactoryBindingPreparationInput, branch = 'factory/issue-49') {
    (input.item as { sessions: unknown }).sessions = {
      plan: { sessionId: 'sess-plan', branch, threadId: 'thread-plan', startedBy: 'plan-owner' },
    };
    (input.item as { stageHistory: unknown }).stageHistory = [
      { stage: 'intake', enteredAt: 't0', exitedAt: 't1', by: 'plan-owner' },
      { stage: 'planning', enteredAt: 't1', exitedAt: 't2', by: 'plan-owner' },
      { stage: 'execute', enteredAt: 't2', exitedAt: null, by: 'approver-1' },
    ];
    (input.record as { approvedBy?: string | null }).approvedBy = 'approver-1';
    return input;
  }

  it("continues a build approved by someone else in the plan owner's session", async () => {
    const { seeded, sourceControl, project, projectRepository, github, planSession } = await planOwnedSession();
    const prepare = vi.fn(async () => ({}) as never);

    await prepareFactoryRuleBinding(
      github,
      { prepare } as unknown as FactoryStartCoordinator,
      seeded.projects,
      boards,
      withPlanSession(bindingInput(project.id, ['execute'], { role: 'work' })),
    );

    const { sessionId, userId } = prepare.mock.calls[0]![0] as unknown as { sessionId: string; userId: string };
    expect(sessionId).toBe(planSession.sessionId);
    expect(userId).toBe('plan-owner');
    await expect(
      sourceControl.sessions.listByProjectRepository({ projectRepositoryId: projectRepository.id }),
    ).resolves.toHaveLength(1);
  });

  it("never runs review in an earlier role's session", async () => {
    const { seeded, project, github, planSession } = await planOwnedSession();
    const prepare = vi.fn(async () => ({}) as never);

    await prepareFactoryRuleBinding(
      github,
      { prepare } as unknown as FactoryStartCoordinator,
      seeded.projects,
      // An older project's Work self-review phase, the review seat right after Building.
      olderWork,
      withPlanSession(bindingInput(project.id, ['review'], { role: 'review' })),
    );

    const { sessionId } = prepare.mock.calls[0]![0] as unknown as { sessionId: string };
    expect(sessionId).not.toBe(planSession.sessionId);
  });

  it('does not inherit an earlier session on a different branch', async () => {
    const { seeded, project, github, planSession } = await planOwnedSession('factory/other');
    const prepare = vi.fn(async () => ({}) as never);

    await prepareFactoryRuleBinding(
      github,
      { prepare } as unknown as FactoryStartCoordinator,
      seeded.projects,
      boards,
      withPlanSession(bindingInput(project.id, ['execute'], { role: 'work' }), 'factory/other'),
    );

    const { sessionId, userId } = prepare.mock.calls[0]![0] as unknown as { sessionId: string; userId: string };
    expect(sessionId).not.toBe(planSession.sessionId);
    expect(userId).toBe('approver-1');
  });

  it("does not inherit an earlier session on another of the card's repositories", async () => {
    const { seeded, sourceControl, project, projectRepository, github } = await seedFactoryWithRepository({
      modelScope: 'user',
    });
    const installation = await sourceControl.installations.upsert({
      orgId: 'org-1',
      connectedByUserId: 'user-1',
      externalId: '123',
    });
    const otherRepository = await sourceControl.repositories.upsert({
      orgId: 'org-1',
      input: { installationId: installation.id, externalId: '789', slug: 'mastra-ai/other', defaultBranch: 'main' },
    });
    const otherLink = await sourceControl.projectRepositories.link({
      orgId: 'org-1',
      connectionId: projectRepository.connectionId,
      repositoryId: otherRepository.id,
    });
    const planSession = await sourceControl.sessions.create({
      sessionId: 'sess-plan',
      projectRepositoryId: otherLink.id,
      orgId: 'org-1',
      userId: 'plan-owner',
      branch: 'factory/issue-49',
      baseBranch: 'main',
      visibility: 'org',
    });
    const prepare = vi.fn(async () => ({}) as never);

    await prepareFactoryRuleBinding(
      github,
      { prepare } as unknown as FactoryStartCoordinator,
      seeded.projects,
      boards,
      withPlanSession(bindingInput(project.id, ['execute'], { role: 'work' })),
    );

    const { sessionId, userId } = prepare.mock.calls[0]![0] as unknown as { sessionId: string; userId: string };
    expect(sessionId).not.toBe(planSession.sessionId);
    expect(userId).toBe('approver-1');
  });

  it('mints a fresh session when the held ref no longer resolves to the project', async () => {
    const { seeded, sourceControl, project, projectRepository, github } = await seedFactoryWithRepository({
      modelScope: 'user',
    });
    const installation = await sourceControl.installations.upsert({
      orgId: 'org-1',
      connectedByUserId: 'user-1',
      externalId: '123',
    });
    const doomedRepository = await sourceControl.repositories.upsert({
      orgId: 'org-1',
      input: { installationId: installation.id, externalId: '789', slug: 'mastra-ai/old', defaultBranch: 'main' },
    });
    const doomedLink = await sourceControl.projectRepositories.link({
      orgId: 'org-1',
      connectionId: projectRepository.connectionId,
      repositoryId: doomedRepository.id,
    });
    const orphaned = await sourceControl.sessions.create({
      sessionId: 'sess-orphaned',
      projectRepositoryId: doomedLink.id,
      orgId: 'org-1',
      userId: 'original-owner',
      branch: 'factory/issue-49',
      baseBranch: 'main',
      visibility: 'org',
    });
    await sourceControl.projectRepositories.unlink({ orgId: 'org-1', id: doomedLink.id });
    const prepare = vi.fn(async () => ({}) as never);
    const input = bindingInput(project.id);
    (input.item as { sessions: unknown }).sessions = {
      triage: {
        sessionId: orphaned.sessionId,
        branch: orphaned.branch,
        threadId: 'thread-orphaned',
        startedBy: 'original-owner',
      },
    };
    (input.record as { approvedBy?: string | null }).approvedBy = 'approver-1';

    await prepareFactoryRuleBinding(
      github,
      { prepare } as unknown as FactoryStartCoordinator,
      seeded.projects,
      boards,
      input,
    );

    const { sessionId, userId } = prepare.mock.calls[0]![0] as unknown as { sessionId: string; userId: string };
    expect(sessionId).not.toBe(orphaned.sessionId);
    expect(userId).toBe('approver-1');
    await expect(sourceControl.sessions.getBySessionId(sessionId)).resolves.toEqual(
      expect.objectContaining({ projectRepositoryId: projectRepository.id }),
    );
  });

  it('mints a fresh session when the held ref lives in another factory project', async () => {
    const { seeded, sourceControl, project, projectRepository, github } = await seedFactoryWithRepository({
      modelScope: 'user',
    });
    const otherProject = await seeded.projects.create({ orgId: 'org-1', userId: 'user-1', input: { name: 'Other' } });
    const installation = await sourceControl.installations.upsert({
      orgId: 'org-1',
      connectedByUserId: 'user-1',
      externalId: '123',
    });
    const otherRepository = await sourceControl.repositories.upsert({
      orgId: 'org-1',
      input: { installationId: installation.id, externalId: '999', slug: 'mastra-ai/other', defaultBranch: 'main' },
    });
    const otherConnection = await sourceControl.connections.create({
      orgId: 'org-1',
      factoryProjectId: otherProject.id,
      installationId: installation.id,
      createdByUserId: 'user-1',
    });
    const otherLink = await sourceControl.projectRepositories.link({
      orgId: 'org-1',
      connectionId: otherConnection.id,
      repositoryId: otherRepository.id,
    });
    const foreign = await sourceControl.sessions.create({
      sessionId: 'sess-foreign',
      projectRepositoryId: otherLink.id,
      orgId: 'org-1',
      userId: 'original-owner',
      branch: 'factory/issue-49',
      baseBranch: 'main',
      visibility: 'org',
    });
    const prepare = vi.fn(async () => ({}) as never);
    const input = bindingInput(project.id);
    (input.item as { sessions: unknown }).sessions = {
      triage: {
        sessionId: foreign.sessionId,
        branch: foreign.branch,
        threadId: 'thread-foreign',
        startedBy: 'original-owner',
      },
    };
    (input.record as { approvedBy?: string | null }).approvedBy = 'approver-1';

    await prepareFactoryRuleBinding(
      github,
      { prepare } as unknown as FactoryStartCoordinator,
      seeded.projects,
      boards,
      input,
    );

    const { sessionId, userId } = prepare.mock.calls[0]![0] as unknown as { sessionId: string; userId: string };
    expect(sessionId).not.toBe(foreign.sessionId);
    expect(userId).toBe('approver-1');
    await expect(sourceControl.sessions.getBySessionId(sessionId)).resolves.toEqual(
      expect.objectContaining({ projectRepositoryId: projectRepository.id }),
    );
  });

  it("attributes an approved decision's run to the approver, not the repo connector, on personal credentials", async () => {
    const { seeded, sourceControl, project, github } = await seedFactoryWithRepository({ modelScope: 'user' });
    const prepare = vi.fn(async () => ({}) as never);

    const input = bindingInput(project.id);
    (input.record as { approvedBy?: string | null }).approvedBy = 'approver-1';
    await prepareFactoryRuleBinding(
      github,
      { prepare } as unknown as FactoryStartCoordinator,
      seeded.projects,
      boards,
      input,
    );

    const { sessionId, userId } = prepare.mock.calls[0]![0] as unknown as { sessionId: string; userId: string };
    expect(userId).toBe('approver-1');
    await expect(sourceControl.sessions.getBySessionId(sessionId)).resolves.toEqual(
      expect.objectContaining({ userId: 'approver-1' }),
    );
  });

  it("opens a card_action run under the clicker's id on personal credentials", async () => {
    const { seeded, sourceControl, project, github } = await seedFactoryWithRepository({ modelScope: 'user' });
    const { item } = await seeded.workItems.upsert({
      orgId: 'org-1',
      userId: 'user-1',
      factoryProjectId: project.id,
      input: {
        externalSource: { integrationId: 'github', type: 'issue', externalId: '49', url: 'https://github.test/i/49' },
        title: 'Broken login',
        stages: ['intake'],
        sessions: {},
        metadata: { githubIssueNumber: 49, repository: 'mastra-ai/mastra', authorTrusted: true },
      },
    });
    const transitions = new FactoryTransitionService({
      storage: seeded.workItems,
      configVersion: 'factory-config-v1',
      boards,
    });
    await transitions.transition({
      orgId: 'org-1',
      factoryProjectId: project.id,
      workItemId: item.id,
      actor: { type: 'human', id: 'clicker-1' },
      board: 'work',
      stage: 'triage',
      expectedRevision: item.revision,
      ingress: { type: 'human', identity: 'click-1' },
      cause: 'card_action',
    });
    const [decision] = await seeded.workItems.listDeferredDecisions('org-1', project.id);
    expect(decision).toMatchObject({ decision: { type: 'invokeSkill' }, approvedBy: 'clicker-1' });

    const prepare = vi.fn(async () => ({}) as never);
    const input = bindingInput(project.id);
    (input.record as { approvedBy?: string | null }).approvedBy = decision!.approvedBy;
    await prepareFactoryRuleBinding(
      github,
      { prepare } as unknown as FactoryStartCoordinator,
      seeded.projects,
      boards,
      input,
    );

    const { sessionId, userId } = prepare.mock.calls[0]![0] as unknown as { sessionId: string; userId: string };
    expect(userId).toBe('clicker-1');
    await expect(sourceControl.sessions.getBySessionId(sessionId)).resolves.toEqual(
      expect.objectContaining({ userId: 'clicker-1' }),
    );
  });

  it("starts an unattributed multi-repository item in the environment's first repository", async () => {
    const { seeded, sourceControl, project, projectRepository, installation, github } =
      await seedFactoryWithRepository();
    const second = await sourceControl.repositories.upsert({
      orgId: 'org-1',
      input: {
        installationId: installation.id,
        externalId: '789',
        slug: 'internetburrito/hydra',
        defaultBranch: 'main',
      },
    });
    await sourceControl.projectRepositories.link({
      orgId: 'org-1',
      connectionId: projectRepository.connectionId,
      repositoryId: second.id,
    });
    const prepare = vi.fn(async () => ({}) as never);
    const input = bindingInput(project.id);
    (input.item as { metadata: Record<string, unknown> | null }).metadata = null;

    await prepareFactoryRuleBinding(github, { prepare }, seeded.projects, boards, input);

    const { sessionId } = prepare.mock.calls[0]![0] as unknown as { sessionId: string };
    await expect(sourceControl.sessions.getBySessionId(sessionId)).resolves.toMatchObject({
      projectRepositoryId: projectRepository.id,
    });
  });

  it('retries an unattributed role in its existing linked repository without choosing the first', async () => {
    const { seeded, sourceControl, project, projectRepository, installation, github } =
      await seedFactoryWithRepository();
    const second = await sourceControl.repositories.upsert({
      orgId: 'org-1',
      input: {
        installationId: installation.id,
        externalId: '789',
        slug: 'internetburrito/hydra',
        defaultBranch: 'main',
      },
    });
    const link = await sourceControl.projectRepositories.link({
      orgId: 'org-1',
      connectionId: projectRepository.connectionId,
      repositoryId: second.id,
    });
    const existing = await sourceControl.sessions.create({
      sessionId: 'sess-hydra',
      projectRepositoryId: link.id,
      orgId: 'org-1',
      userId: 'original-owner',
      branch: 'factory/issue-49',
      baseBranch: 'main',
      visibility: 'org',
    });
    const input = bindingInput(project.id);
    (input.item as { metadata: Record<string, unknown> | null }).metadata = null;
    (input.item as { sessions: unknown }).sessions = {
      triage: { sessionId: existing.sessionId, branch: existing.branch, threadId: 'thread-existing' },
    };
    const prepare = vi.fn(async () => ({}) as never);

    await prepareFactoryRuleBinding(github, { prepare }, seeded.projects, boards, input);

    expect(prepare).toHaveBeenCalledWith(expect.objectContaining({ sessionId: existing.sessionId }));
    await expect(
      sourceControl.sessions.listByProjectRepository({ projectRepositoryId: projectRepository.id }),
    ).resolves.toHaveLength(0);
  });

  it("names the card's repository when it is linked but not pre-cloned", async () => {
    const { seeded, sourceControl, project, projectRepository, github } = await seedFactoryWithRepository();
    await sourceControl.projectRepositories.update({
      orgId: 'org-1',
      id: projectRepository.id,
      input: { inEnvironment: false },
    });
    const prepare = vi.fn<FactoryStartCoordinator['prepare']>();

    const error = await prepareFactoryRuleBinding(
      github,
      { prepare },
      seeded.projects,
      boards,
      bindingInput(project.id),
    ).catch(failure => failure);

    expect(error).toBeInstanceOf(FactoryDispatchError);
    expect(error).toMatchObject({ code: 'source_repository_missing' });
    expect(error.message).toBe(
      'Repository mastra-ai/mastra is linked but not pre-cloned for this Factory. Turn on Pre-clone under Settings → Repositories, then retry.',
    );
    expect(prepare).not.toHaveBeenCalled();
  });

  it('classifies a missing source-control connection', async () => {
    const { seeded, github } = await seedFactoryWithRepository();
    const disconnected = await seeded.projects.create({
      orgId: 'org-1',
      userId: 'user-1',
      input: { name: 'Disconnected' },
    });
    const prepare = vi.fn<FactoryStartCoordinator['prepare']>();

    const error = await prepareFactoryRuleBinding(
      github,
      { prepare },
      seeded.projects,
      boards,
      bindingInput(disconnected.id),
    ).catch(failure => failure);

    expect(error).toBeInstanceOf(FactoryDispatchError);
    expect(error).toMatchObject({ code: 'source_control_missing' });
    expect(prepare).not.toHaveBeenCalled();
  });

  it('moves a card out of Intake into its role lane, and nowhere else', async () => {
    const { seeded, project, github } = await seedFactoryWithRepository();
    const prepare = vi.fn(async () => ({}) as never);

    // A rule-started review on a pull request's card still sitting in Intake enters
    // PR review, exactly like a manual click on the same action would.
    await prepareFactoryRuleBinding(
      github,
      { prepare } as unknown as FactoryStartCoordinator,
      seeded.projects,
      boards,
      bindingInput(project.id, ['intake'], { role: 'review', board: 'work', pullRequest: true }),
    );
    expect(prepare).toHaveBeenCalledWith(expect.objectContaining({ destinationStage: 'pr-review' }));

    // Each Work seat leaves Intake for the lane the board assigns it.
    for (const [role, lane] of [
      ['triage', 'triage'],
      ['plan', 'planning'],
      ['work', 'execute'],
    ] as const) {
      await prepareFactoryRuleBinding(
        github,
        { prepare } as unknown as FactoryStartCoordinator,
        seeded.projects,
        boards,
        bindingInput(project.id, ['intake'], { role }),
      );
      expect(prepare).toHaveBeenLastCalledWith(expect.objectContaining({ destinationStage: lane }));
    }

    // Roles don't own lanes: the Done close-out runs in the triage seat, and
    // starting it must not drag the finished card back to Triage.
    await prepareFactoryRuleBinding(
      github,
      { prepare } as unknown as FactoryStartCoordinator,
      seeded.projects,
      boards,
      bindingInput(project.id, ['done'], { role: 'triage' }),
    );
    expect(prepare).toHaveBeenLastCalledWith(expect.objectContaining({ destinationStage: 'done' }));
  });

  it('leaves a custom resting phase for the lane its board assigns the role', async () => {
    const { seeded, project, github } = await seedFactoryWithRepository();
    const prepare = vi.fn(async () => ({}) as never);
    const custom = createBoardRegistry({ boards: [createTestBoard()] });

    await prepareFactoryRuleBinding(
      github,
      { prepare } as unknown as FactoryStartCoordinator,
      seeded.projects,
      custom,
      bindingInput(project.id, ['queued'], { role: 'release', board: 'release' }),
    );
    expect(prepare).toHaveBeenLastCalledWith(expect.objectContaining({ destinationStage: 'shipping' }));

    // Work's roles mean nothing on this board: from rest they have no lane.
    const error = await prepareFactoryRuleBinding(
      github,
      { prepare } as unknown as FactoryStartCoordinator,
      seeded.projects,
      custom,
      bindingInput(project.id, ['queued'], { role: 'work', board: 'release' }),
    ).catch(failure => failure);
    expect(error).toMatchObject({ code: 'unsupported_provider_item' });

    // Already working: the run stays where the card is.
    await prepareFactoryRuleBinding(
      github,
      { prepare } as unknown as FactoryStartCoordinator,
      seeded.projects,
      custom,
      bindingInput(project.id, ['shipping'], { role: 'release', board: 'release' }),
    );
    expect(prepare).toHaveBeenLastCalledWith(expect.objectContaining({ destinationStage: 'shipping' }));
  });

  it('gives a board installed as work in place of the built-in one only the lanes it declares', async () => {
    const { seeded, project, github } = await seedFactoryWithRepository();
    const prepare = vi.fn(async () => ({}) as never);
    const replacement = boardRegistryOf([
      defineBoard({
        id: 'work',
        name: 'Work',
        initialPhase: 'intake',
        phases: {
          intake: { kind: 'resting', name: 'Intake', nextPhases: ['fixing', 'done'] },
          fixing: { kind: 'working', name: 'Fixing', runner: { context: 'work' }, nextPhases: ['done'] },
          done: { kind: 'terminal', name: 'Done' },
        },
      }),
    ]);
    const start = (role: string) =>
      prepareFactoryRuleBinding(
        github,
        { prepare } as unknown as FactoryStartCoordinator,
        seeded.projects,
        replacement,
        bindingInput(project.id, ['intake'], { role }),
      );

    // No `execute` phase here, so the built-in Work lane does not apply.
    await start('work');
    expect(prepare).toHaveBeenLastCalledWith(expect.objectContaining({ destinationStage: 'fixing' }));
    // Nor is there a Planning phase for the old `plan` role.
    expect(await start('plan').catch(failure => failure)).toMatchObject({ code: 'unsupported_provider_item' });
  });

  it('rejects runs with no lane before creating a source-control session', async () => {
    const { seeded, sourceControl, project, github } = await seedFactoryWithRepository();
    const createSession = vi.spyOn(sourceControl.sessions, 'create');
    const prepare = vi.fn<FactoryStartCoordinator['prepare']>();

    const error = await prepareFactoryRuleBinding(
      github,
      { prepare },
      seeded.projects,
      boards,
      // From Intake the lane comes from the role; an unmapped role fails loud.
      bindingInput(project.id, ['intake'], { role: 'spectator' }),
    ).catch(failure => failure);

    expect(error).toBeInstanceOf(FactoryDispatchError);
    expect(error).toMatchObject({ code: 'unsupported_provider_item' });
    expect(createSession).not.toHaveBeenCalled();
    expect(prepare).not.toHaveBeenCalled();
  });

  it('starts a manual card run on its id-derived branch', async () => {
    const { seeded, sourceControl, project, github } = await seedFactoryWithRepository();
    const prepare = vi.fn<FactoryStartCoordinator['prepare']>();
    const input = bindingInput(project.id);
    input.item.externalSource = null;

    await prepareFactoryRuleBinding(github, { prepare }, seeded.projects, boards, input);

    const { sessionId } = prepare.mock.calls[0]![0];
    await expect(sourceControl.sessions.getBySessionId(sessionId)).resolves.toEqual(
      expect.objectContaining({ branch: 'factory/item-item-1', baseBranch: 'main' }),
    );
  });
});
