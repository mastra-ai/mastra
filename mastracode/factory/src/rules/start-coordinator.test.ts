import type { FactoryRuleActor } from '@internal/factory-contract';
import { RequestContext } from '@mastra/core/request-context';

import { describe, expect, it, vi } from 'vitest';
import { DispatcherBoardEngine } from '../board-engine/engine.js';
import { createBoardRegistry } from '../boards/index.js';
import { createPolicyTestRegistry } from '../boards/test-utils.js';
import { DEFAULT_OBSERVATION_THRESHOLD, DEFAULT_REFLECTION_THRESHOLD } from '../session/memory-settings-hydration.js';
import { createFactoryStorageForTests } from '../storage/test-utils.js';
import { FactoryStartCoordinator } from './start-coordinator.js';
import { FactoryTransitionService } from './transition-service.js';

const { primeTenant } = vi.hoisted(() => ({ primeTenant: vi.fn() }));
vi.mock('../routes/tenant-credentials.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../routes/tenant-credentials.js')>();
  return {
    ...actual,
    primeTenantCredentialsForTenant: (...args: Parameters<typeof actual.primeTenantCredentialsForTenant>) => {
      primeTenant(...args);
      return actual.primeTenantCredentialsForTenant(...args);
    },
  };
});

const PROJECT_ID = '11111111-2222-4333-8444-555555555555';

function makeController(sendMessage = vi.fn(async () => {})) {
  let threadId: string | undefined;
  const session = {
    thread: {
      list: vi.fn(async () => []),
      switch: vi.fn(async ({ threadId: id }: { threadId: string }) => {
        threadId = id;
      }),
      create: vi.fn(async () => {
        threadId = 'unexpected-thread';
        return { id: threadId };
      }),
      rename: vi.fn(async () => {}),
      setSetting: vi.fn(async () => {}),
      requireId: vi.fn(() => {
        if (!threadId) throw new Error('missing thread');
        return threadId;
      }),
    },
    getWorkspace: vi.fn(() => ({ skills: undefined })),
    state: { get: vi.fn(() => ({})), set: vi.fn(async () => {}) },
    permissions: { setForTool: vi.fn(async () => {}) },
    mode: { resolve: () => ({ defaultModelId: 'openai/gpt-5.5' }) },
    model: { switch: vi.fn(async () => {}) },
    subagents: { model: { set: vi.fn(async () => {}) } },
    om: {
      observer: { modelId: vi.fn(() => undefined), switchModel: vi.fn(async () => {}) },
      reflector: { modelId: vi.fn(() => undefined), switchModel: vi.fn(async () => {}) },
    },
    sendMessage,
  };
  return {
    controller: {
      queryThreadById: vi.fn(async () => null),
      createSession: vi.fn(
        async ({ threadId: exactThreadId }: { threadId: string; requestContext?: { get(key: string): unknown } }) => {
          threadId = exactThreadId;
          return session;
        },
      ),
    },
    session,
    sendMessage,
  };
}

function makeSourceControl(integrationId = 'github') {
  const sessions = new Map([
    [
      'session-1',
      {
        id: 'source-session-1',
        sessionId: 'session-1',
        projectRepositoryId: 'project-repository-1',
        orgId: 'org-1',
        userId: 'user-1',
        branch: 'factory/issue-1',
        baseBranch: 'main',
      },
    ],
    [
      'session-2',
      {
        id: 'source-session-2',
        sessionId: 'session-2',
        projectRepositoryId: 'project-repository-2',
        orgId: 'org-2',
        userId: 'user-1',
        branch: 'factory/issue-2',
        baseBranch: 'main',
      },
    ],
  ]);
  return {
    integrationId,
    sessions: { getBySessionId: vi.fn(async (sessionId: string) => sessions.get(sessionId) ?? null) },
    projectRepositories: {
      get: vi.fn(async ({ id }: { id: string }) => ({ id, connectionId: `connection-${id}` })),
      listByProject: vi.fn(async () => []),
      list: vi.fn(async ({ connectionId }: { connectionId: string }) => {
        const suffix = connectionId.endsWith('2') ? '2' : '1';
        return [{ id: `project-repository-${suffix}`, repositoryId: `repository-${suffix}` }];
      }),
    },
    repositories: {
      get: vi.fn(async ({ id }: { id: string }) => ({
        id,
        externalId: id.endsWith('2') ? '2' : '1',
        slug: 'owner/repo',
      })),
    },
    connections: {
      get: vi.fn(async () => ({ factoryProjectId: PROJECT_ID })),
      list: vi.fn(async ({ orgId }: { orgId: string }) => [
        { id: `connection-project-repository-${orgId === 'org-2' ? '2' : '1'}`, integrationId },
      ]),
    },
  };
}

function startRequest(
  overrides: Partial<{
    sessionId: string;
    kickoffKey: string;
    role: string;
    modelScope: 'factory' | 'user';
    defaultModelId: string;
    id: string;
  }> = {},
) {
  return {
    orgId: 'org-1',
    userId: 'user-1',
    factoryProjectId: PROJECT_ID,
    sessionId: overrides.sessionId ?? 'session-1',
    threadTitle: 'Investigate issue 1',
    kickoffKey: overrides.kickoffKey ?? 'kickoff-1',
    destinationStage: 'intake' as const,
    modelScope: overrides.modelScope ?? ('factory' as const),
    defaultModelId: overrides.defaultModelId,
    workItem: {
      id: overrides.id,
      role: overrides.role ?? 'work',
      input: {
        externalSource: {
          integrationId: 'github',
          type: 'issue' as const,
          externalId: '1',
        },
        title: 'Fix issue 1',
        stages: ['intake'],
        sessions: {},
        // Written by a collaborator, so the run shares the Factory's memory.
        metadata: { authorTrusted: true },
      },
    },
  };
}

describe('FactoryStartCoordinator', () => {
  it('retries an unattributed item only in its existing role session', async () => {
    const seed = await createFactoryStorageForTests();
    const item = await seed.workItems.upsert({
      orgId: 'org-1',
      userId: 'user-1',
      factoryProjectId: PROJECT_ID,
      input: {
        title: 'Fix issue 1',
        stages: ['intake'],
        sessions: { work: { sessionId: 'session-1', branch: 'factory/issue-1', threadId: 'session-1' } },
        metadata: {},
      },
    });
    const sourceControl = makeSourceControl();
    sourceControl.projectRepositories.get.mockImplementation(async ({ id }) => ({
      id,
      connectionId: `connection-${id}`,
      repositoryId: id === 'project-repository-1' ? 'repository-1' : 'repository-2',
    }));
    sourceControl.projectRepositories.list.mockResolvedValue([
      { id: 'project-repository-2', repositoryId: 'repository-2' },
      { id: 'project-repository-1', repositoryId: 'repository-1' },
    ]);
    sourceControl.repositories.get.mockImplementation(async ({ id }) => ({
      id,
      externalId: id.endsWith('2') ? '2' : '1',
      slug: id.endsWith('2') ? 'owner/other' : 'owner/repo',
    }));
    const { controller } = makeController();
    const coordinator = new FactoryStartCoordinator(
      controller as never,
      seed.workItems,
      undefined,
      sourceControl as never,
    );

    await expect(coordinator.prepare(startRequest({ id: item.item.id }))).resolves.toMatchObject({
      sessionId: 'session-1',
    });
    expect(controller.createSession).toHaveBeenCalledTimes(1);
  });

  it('commits the item session, exact binding, and durable pending start', async () => {
    const seed = await createFactoryStorageForTests();
    const storage = seed.workItems;
    const { controller, sendMessage } = makeController();
    const coordinator = new FactoryStartCoordinator(
      controller as never,
      storage,
      undefined,
      makeSourceControl() as never,
    );

    const prepared = await coordinator.prepare(startRequest());

    expect(prepared).toMatchObject({
      threadId: 'session-1',
      resourceId: PROJECT_ID,
      sessionId: 'session-1',
      kickoffStatus: 'sent',
      replayed: false,
    });
    expect((await storage.listPendingStarts('org-1', PROJECT_ID))[0]?.status).toBe('sent');
    // The binding names the session and its thread; the resource is the Factory.
    expect(
      await storage.findRunBindingByThread({
        orgId: 'org-1',
        resourceId: PROJECT_ID,
        sessionId: 'session-1',
        threadId: 'session-1',
      }),
    ).toMatchObject({ factoryProjectId: PROJECT_ID, resourceId: PROJECT_ID, sessionId: 'session-1' });
    const session = await vi.mocked(controller.createSession).mock.results[0]?.value;
    expect(session.thread.rename).toHaveBeenCalledWith({ title: 'Investigate issue 1', pin: false });
    expect(session.permissions.setForTool).toHaveBeenCalledWith({
      toolName: 'factory_report_outcome',
      policy: 'allow',
    });
    expect(session.state.set).toHaveBeenCalledWith(
      expect.objectContaining({
        factoryModelScope: 'factory',
        factoryOwnerUserId: 'user-1',
        pluginInstructions: [
          "Target repository: owner/repo. Before editing files or creating a pull request, verify this session's checkout matches the target repository.",
        ],
      }),
    );
    const requestContext = vi.mocked(controller.createSession).mock.calls[0]?.[0].requestContext;
    expect(requestContext?.get('user')).toEqual({
      workosId: 'user-1',
      organizationId: 'org-1',
    });
    expect(sendMessage).not.toHaveBeenCalled();
    const item = await storage.get({ orgId: 'org-1', id: prepared.workItemId });
    expect(item?.sessions.work).toMatchObject({
      threadId: 'session-1',
      sessionId: 'session-1',
      branch: 'factory/issue-1',
      startedBy: 'user-1',
    });
    expect((await seed.audit.list({ orgId: 'org-1', factoryProjectId: PROJECT_ID })).events).toEqual([]);
  });

  it('resolves GitLab-backed runs from the GitLab source-control partition', async () => {
    const storage = (await createFactoryStorageForTests()).workItems;
    const { controller } = makeController();
    const githubSourceControl = makeSourceControl();
    const gitlabSourceControl = makeSourceControl('gitlab');
    const resolveSourceControl = vi.fn(request =>
      request.workItem.input.externalSource?.integrationId === 'gitlab'
        ? (gitlabSourceControl as never)
        : (githubSourceControl as never),
    );
    const coordinator = new FactoryStartCoordinator(controller as never, storage, undefined, resolveSourceControl);
    const request = startRequest();
    request.workItem.input.externalSource.integrationId = 'gitlab';

    await coordinator.prepare(request);

    expect(resolveSourceControl).toHaveBeenCalledWith(request);
    expect(gitlabSourceControl.sessions.getBySessionId).toHaveBeenCalledWith('session-1');
    expect(githubSourceControl.sessions.getBySessionId).not.toHaveBeenCalled();
  });

  it('seeds caller identity into an existing request context', async () => {
    const storage = (await createFactoryStorageForTests()).workItems;
    const { controller } = makeController();
    const coordinator = new FactoryStartCoordinator(
      controller as never,
      storage,
      undefined,
      makeSourceControl() as never,
    );
    const requestContext = new RequestContext();

    await coordinator.prepare({ ...startRequest(), requestContext });

    expect(requestContext.get('user')).toEqual({
      workosId: 'user-1',
      organizationId: 'org-1',
    });
  });

  it('keeps an authenticated identity unchanged', async () => {
    const storage = (await createFactoryStorageForTests()).workItems;
    const { controller } = makeController();
    const coordinator = new FactoryStartCoordinator(
      controller as never,
      storage,
      undefined,
      makeSourceControl() as never,
    );
    const requestContext = new RequestContext();
    requestContext.set('user', { workosId: 'authenticated-user', organizationId: 'org-1' });

    await coordinator.prepare({ ...startRequest(), requestContext });

    expect(requestContext.get('user')).toEqual({
      workosId: 'authenticated-user',
      organizationId: 'org-1',
    });
  });

  it("applies the owner's default model and stamps user scope", async () => {
    const storage = (await createFactoryStorageForTests()).workItems;
    const { controller, session } = makeController();
    const coordinator = new FactoryStartCoordinator(
      controller as never,
      storage,
      undefined,
      makeSourceControl() as never,
      undefined,
      {
        projects: {
          getById: vi.fn(async () => ({
            orgId: 'org-1',
            modelScope: 'user',
            defaultModelId: 'anthropic/factory-model',
          })),
        } as never,
        modelDefaults: {
          get: vi.fn(async () => ({ modelId: 'openai/owner-model' })),
        } as never,
      },
    );

    await coordinator.prepare(startRequest());

    expect(session.model.switch).toHaveBeenCalledWith('openai/owner-model');
    expect(session.state.set).toHaveBeenCalledWith(
      expect.objectContaining({ factoryModelScope: 'user', factoryOwnerUserId: 'user-1' }),
    );
  });

  it("runs a hybrid Factory's work item on the Factory default and organization scope", async () => {
    primeTenant.mockClear();
    const storage = (await createFactoryStorageForTests()).workItems;
    const { controller, session } = makeController();
    const modelDefaults = { get: vi.fn(async () => ({ modelId: 'openai/owner-model' })) };
    const coordinator = new FactoryStartCoordinator(
      controller as never,
      storage,
      undefined,
      makeSourceControl() as never,
      undefined,
      {
        projects: {
          getById: vi.fn(async () => ({
            orgId: 'org-1',
            modelScope: 'hybrid',
            defaultModelId: 'anthropic/factory-model',
          })),
        } as never,
        modelDefaults: modelDefaults as never,
      },
    );

    await coordinator.prepare(startRequest());

    expect(session.model.switch).toHaveBeenCalledWith('anthropic/factory-model');
    expect(modelDefaults.get).not.toHaveBeenCalled();
    expect(session.state.set).toHaveBeenCalledWith(
      expect.objectContaining({ factoryModelScope: 'factory', factoryOwnerUserId: 'user-1' }),
    );
    expect(primeTenant).toHaveBeenCalledWith(expect.objectContaining({ credentialScope: 'factory' }));
  });

  it('applies the Factory default model before preparing a board run', async () => {
    const storage = (await createFactoryStorageForTests()).workItems;
    const { controller, session } = makeController();
    const coordinator = new FactoryStartCoordinator(
      controller as never,
      storage,
      undefined,
      makeSourceControl() as never,
    );

    await coordinator.prepare(startRequest({ defaultModelId: 'anthropic/claude-fable-5' }));

    expect(session.model.switch).toHaveBeenCalledWith('anthropic/claude-fable-5');
  });

  it('leaves persisted observational-memory settings for per-invocation resolution', async () => {
    const storage = await createFactoryStorageForTests();
    await storage.memorySettings.patch({
      orgId: 'org-1',
      userId: 'user-1',
      patch: {
        observerModelId: 'anthropic/claude-haiku-4-5',
        reflectorModelId: 'anthropic/claude-haiku-4-5',
        observationThreshold: 12_000,
        reflectionThreshold: 23_000,
        observeAttachments: false,
      },
    });
    const { controller, session } = makeController();
    const coordinator = new FactoryStartCoordinator(
      controller as never,
      storage.workItems,
      undefined,
      makeSourceControl() as never,
    );

    await coordinator.prepare(startRequest());

    expect(session.om.observer.switchModel).not.toHaveBeenCalled();
    expect(session.om.reflector.switchModel).not.toHaveBeenCalled();
    expect(session.state.set).not.toHaveBeenCalledWith(
      expect.objectContaining({ observationThreshold: expect.any(Number) }),
    );
  });

  it('continues preparing a board run when its saved default model is no longer available', async () => {
    const storage = (await createFactoryStorageForTests()).workItems;
    const { controller, session } = makeController();
    session.model.switch.mockRejectedValueOnce(new Error('Unknown model'));
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const coordinator = new FactoryStartCoordinator(
      controller as never,
      storage,
      undefined,
      makeSourceControl() as never,
    );

    await expect(
      coordinator.prepare(startRequest({ defaultModelId: 'anthropic/claude-fable-5' })),
    ).resolves.toMatchObject({ threadId: 'session-1', kickoffStatus: 'sent' });
    expect(warn).toHaveBeenCalledWith('[Factory Start] Failed to apply scoped default model', {
      modelId: 'anthropic/claude-fable-5',
      error: 'Unknown model',
    });
    warn.mockRestore();
  });

  it('binds before requesting the governed run-stage transition', async () => {
    const storage = (await createFactoryStorageForTests()).workItems;
    let bindingsDuringRule = 0;
    const transitionService = new FactoryTransitionService({
      storage,
      configVersion: 'rules-v1',
      boards: createPolicyTestRegistry(async context => {
        if (context.toStage === 'execute') {
          bindingsDuringRule = (await storage.listRunBindings('org-1', PROJECT_ID)).length;
        }
        return undefined;
      }),
    });
    const { controller, sendMessage } = makeController();
    const coordinator = new FactoryStartCoordinator(
      controller as never,
      storage,
      new DispatcherBoardEngine({ transitionService, workItems: storage, boards: createBoardRegistry() }),
      makeSourceControl() as never,
    );

    const prepared = await coordinator.prepare({ ...startRequest(), destinationStage: 'execute' });

    expect(prepared.revision).toBe(2);
    expect((await storage.get({ orgId: 'org-1', id: prepared.workItemId }))?.stages).toEqual(['execute']);
    expect(bindingsDuringRule).toBe(1);
    expect(sendMessage).not.toHaveBeenCalled();
    expect((await storage.listPendingStarts('org-1', PROJECT_ID))[0]?.status).toBe('sent');
  });

  describe('who a start that moves the card is recorded as', () => {
    const FACTORY = `factory-project:${PROJECT_ID}`;

    async function startOnFactorySession(startedBy?: FactoryRuleActor) {
      const storage = (await createFactoryStorageForTests()).workItems;
      const audit = vi.fn(async (_event: { actorId: string; actorType: string }) => null);
      const transitionService = new FactoryTransitionService({
        storage,
        configVersion: 'rules-v1',
        boards: createPolicyTestRegistry(async () => undefined),
        audit: { record: audit } as never,
      });
      const transition = vi.spyOn(transitionService, 'transition');
      const sourceControl = makeSourceControl();
      // The Factory owns the session the run starts in.
      const session = await sourceControl.sessions.getBySessionId('session-1');
      (session as { userId: string }).userId = FACTORY;
      const coordinator = new FactoryStartCoordinator(
        makeController().controller as never,
        storage,
        new DispatcherBoardEngine({ transitionService, workItems: storage, boards: createBoardRegistry() }),
        sourceControl as never,
      );
      const prepared = await coordinator.prepare({
        ...startRequest(),
        userId: FACTORY,
        destinationStage: 'execute',
        ...(startedBy ? { startedBy } : {}),
      });
      const item = await storage.get({ orgId: 'org-1', id: prepared.workItemId });
      const entered = item?.stageHistory.find(entry => entry.stage === 'execute');
      const [recorded] = audit.mock.calls.map(([event]) => ({ actorId: event.actorId, actorType: event.actorType }));
      return { movedAs: transition.mock.calls[0]![0].actor, enteredBy: entered?.by, recorded };
    }

    it('names the person who started the work, not the Factory that owns the session', async () => {
      await expect(startOnFactorySession({ type: 'human', id: 'user-mover' })).resolves.toEqual({
        movedAs: { type: 'human', id: 'user-mover' },
        enteredBy: 'user-mover',
        recorded: { actorId: 'user-mover', actorType: 'human' },
      });
    });

    it('names the Factory as a system, never a person, when nobody started the work', async () => {
      await expect(startOnFactorySession()).resolves.toEqual({
        movedAs: { type: 'system', id: FACTORY },
        enteredBy: FACTORY,
        recorded: { actorId: FACTORY, actorType: 'system' },
      });
    });

    it('names the agent that started the work as an agent, never a person', async () => {
      await expect(
        startOnFactorySession({ type: 'agent', bindingId: 'binding-earlier', role: 'triage' }),
      ).resolves.toEqual({
        movedAs: { type: 'agent', bindingId: 'binding-earlier', role: 'triage' },
        enteredBy: 'agent:binding-earlier',
        recorded: { actorId: 'agent:binding-earlier', actorType: 'agent' },
      });
    });
  });

  it('binds the controller session to the exact Factory session thread', async () => {
    const storage = (await createFactoryStorageForTests()).workItems;
    const { controller, session } = makeController();
    const coordinator = new FactoryStartCoordinator(
      controller as never,
      storage,
      undefined,
      makeSourceControl() as never,
    );

    const prepared = await coordinator.prepare(startRequest());

    expect(prepared).toMatchObject({ threadId: 'session-1', resourceId: PROJECT_ID, sessionId: 'session-1' });
    // Addressed by its session id, bound to the session's own thread, and
    // running under the Factory so its memory is shared with other runs.
    expect(controller.createSession).toHaveBeenCalledWith(
      expect.objectContaining({
        id: 'session-1',
        resourceId: PROJECT_ID,
        threadId: 'session-1',
        tags: { factoryProjectId: PROJECT_ID, projectRepositoryId: 'project-repository-1' },
      }),
    );
    // Bound-agent gates (transition tool, factory-phase processor) resolve the
    // session address from controller state — the coordinator must seed it
    // server-side, never relying on a browser connecting to set it.
    expect(session.state.set).toHaveBeenCalledWith(
      expect.objectContaining({
        factoryProjectId: PROJECT_ID,
        projectRepositoryId: 'project-repository-1',
        factoryOrgId: 'org-1',
        pluginInstructions: [
          "Target repository: owner/repo. Before editing files or creating a pull request, verify this session's checkout matches the target repository.",
        ],
      }),
    );
    expect(session.thread.list).not.toHaveBeenCalled();
    expect(session.thread.switch).not.toHaveBeenCalled();
    expect(session.thread.create).not.toHaveBeenCalled();
  });

  it('tags pull-request review sessions with untrustedCheckout', async () => {
    const storage = (await createFactoryStorageForTests()).workItems;
    const { controller, session } = makeController();
    const coordinator = new FactoryStartCoordinator(
      controller as never,
      storage,
      undefined,
      makeSourceControl() as never,
    );

    const request = startRequest({ role: 'review' });
    request.workItem.input.externalSource.type = 'pull-request' as never;
    await coordinator.prepare(request);

    // The PR checkout is attacker-writable third-party content — the SDK
    // reads this flag to skip AGENTS.md/CLAUDE.md ingestion for the session.
    // `baseRef` carries the trusted ref (the session's base branch) that the
    // SDK may serve instruction files from instead.
    expect(session.state.set).toHaveBeenCalledWith(
      expect.objectContaining({
        factoryProjectId: PROJECT_ID,
        projectRepositoryId: 'project-repository-1',
        factoryOrgId: 'org-1',
        untrustedCheckout: true,
        baseRef: 'main',
        pluginInstructions: [
          "Target repository: owner/repo. Before editing files or creating a pull request, verify this session's checkout matches the target repository.",
        ],
      }),
    );
  });

  it.each([
    ['pr-review', 'pr-review', true],
    ['review', 'review', false],
    // Started from Intake: the card reaches PR review only after the session is ready.
    ['intake', 'pr-review', true],
  ] as const)(
    "treats an issue card's checkout from %s into %s as untrusted only when it reviews an attached pull request",
    async (stage, destinationStage, untrusted) => {
      const storage = (await createFactoryStorageForTests()).workItems;
      const { item } = await storage.upsert({
        orgId: 'org-1',
        userId: 'user-1',
        factoryProjectId: PROJECT_ID,
        input: {
          board: 'work',
          title: 'Fix issue 1',
          stages: [stage],
          externalSource: { integrationId: 'github', type: 'issue', externalId: '1' },
          metadata: { authorTrusted: true },
        },
      });
      // A maintainer's pull request: trusted author, but its branch can still carry anyone's AGENTS.md.
      await storage.attachSource({
        orgId: 'org-1',
        id: item.id,
        source: { integrationId: 'github', type: 'pull-request', externalId: 'github:10:pull-request:34' },
        metadata: { githubPullRequestNumber: 34, state: 'open', authorTrusted: true },
      });
      const { controller, session } = makeController();
      const coordinator = new FactoryStartCoordinator(
        controller as never,
        storage,
        new DispatcherBoardEngine({
          workItems: storage,
          boards: createBoardRegistry(),
          transitionService: new FactoryTransitionService({
            storage,
            configVersion: 'rules-v1',
            boards: createBoardRegistry(),
          }),
        }),
        makeSourceControl() as never,
        undefined,
        undefined,
        createBoardRegistry(),
      );

      await coordinator.prepare({ ...startRequest({ role: 'review', id: item.id }), destinationStage });

      const flagged = session.state.set.mock.calls.some(
        ([state]) => (state as { untrustedCheckout?: boolean }).untrustedCheckout === true,
      );
      expect(flagged).toBe(untrusted);
    },
  );

  it('falls back to intake metadata for baseRef when the session record has no base branch', async () => {
    const storage = (await createFactoryStorageForTests()).workItems;
    const { controller, session } = makeController();
    const sourceControl = makeSourceControl();
    const record = await sourceControl.sessions.getBySessionId('session-1');
    record!.baseBranch = '';
    const coordinator = new FactoryStartCoordinator(controller as never, storage, undefined, sourceControl as never);

    const request = startRequest({ role: 'review' });
    request.workItem.input.externalSource.type = 'pull-request' as never;
    request.workItem.input.metadata = { baseBranch: 'release-1.x' };
    await coordinator.prepare(request);

    expect(session.state.set).toHaveBeenCalledWith(
      expect.objectContaining({
        factoryProjectId: PROJECT_ID,
        projectRepositoryId: 'project-repository-1',
        factoryOrgId: 'org-1',
        untrustedCheckout: true,
        baseRef: 'release-1.x',
        pluginInstructions: [
          "Target repository: owner/repo. Before editing files or creating a pull request, verify this session's checkout matches the target repository.",
        ],
      }),
    );
  });

  it('does not tag issue work sessions with untrustedCheckout', async () => {
    const storage = (await createFactoryStorageForTests()).workItems;
    const { controller, session } = makeController();
    const coordinator = new FactoryStartCoordinator(
      controller as never,
      storage,
      undefined,
      makeSourceControl() as never,
    );

    await coordinator.prepare(startRequest());

    expect(session.state.set).toHaveBeenCalledWith(
      expect.objectContaining({
        factoryProjectId: PROJECT_ID,
        projectRepositoryId: 'project-repository-1',
        factoryOrgId: 'org-1',
        pluginInstructions: [
          "Target repository: owner/repo. Before editing files or creating a pull request, verify this session's checkout matches the target repository.",
        ],
      }),
    );
  });

  it('reuses the exact Factory session thread across roles', async () => {
    const storage = (await createFactoryStorageForTests()).workItems;
    const { controller, session } = makeController();
    const coordinator = new FactoryStartCoordinator(
      controller as never,
      storage,
      undefined,
      makeSourceControl() as never,
    );

    const triage = await coordinator.prepare(startRequest({ role: 'triage', kickoffKey: 'triage-1' }));
    const plan = await coordinator.prepare(startRequest({ id: triage.workItemId, role: 'plan', kickoffKey: 'plan-1' }));

    expect(plan.threadId).toBe('session-1');
    expect(plan.threadId).toBe(triage.threadId);
    expect(session.thread.create).not.toHaveBeenCalled();
    expect(session.thread.switch).not.toHaveBeenCalled();
    expect(session.thread.setSetting).toHaveBeenCalledWith({ key: 'factoryWorkItemId', value: triage.workItemId });
    const item = await storage.get({ orgId: 'org-1', id: triage.workItemId });
    expect(item?.sessions.triage?.threadId).toBe(triage.threadId);
    expect(item?.sessions.plan?.threadId).toBe(triage.threadId);
  });

  it('keeps the bound pending start recoverable and sends nothing when the governed transition rejects', async () => {
    const storage = (await createFactoryStorageForTests()).workItems;
    const transitionService = new FactoryTransitionService({
      storage,
      configVersion: 'rules-v1',
      boards: createPolicyTestRegistry(context =>
        context.toStage === 'execute' ? { type: 'reject', code: 'forbidden', reason: 'Blocked' } : undefined,
      ),
    });
    const { controller, sendMessage } = makeController();
    const filings: unknown[] = [];
    const coordinator = new FactoryStartCoordinator(
      controller as never,
      storage,
      new DispatcherBoardEngine({ transitionService, workItems: storage, boards: createBoardRegistry() }),
      makeSourceControl() as never,
      undefined,
      undefined,
      undefined,
      event => {
        filings.push(event);
      },
    );

    await expect(coordinator.prepare({ ...startRequest(), destinationStage: 'execute' })).rejects.toMatchObject({
      result: { status: 'rejected', code: 'forbidden' },
    });

    expect(filings).toEqual([expect.objectContaining({ source: 'github-issue' })]);
    expect(await storage.list({ orgId: 'org-1', factoryProjectId: PROJECT_ID })).toHaveLength(1);
    expect(sendMessage).not.toHaveBeenCalled();
    expect(await storage.listRunBindings('org-1', PROJECT_ID)).toHaveLength(1);
    expect((await storage.listPendingStarts('org-1', PROJECT_ID))[0]).toMatchObject({ status: 'failed' });
  });

  it('never sends a kickoff when the binding transaction fails', async () => {
    const storage = (await createFactoryStorageForTests()).workItems;
    vi.spyOn(storage, 'prepareRunStart').mockRejectedValueOnce(new Error('commit failed'));
    const { controller, sendMessage } = makeController();
    const coordinator = new FactoryStartCoordinator(
      controller as never,
      storage,
      undefined,
      makeSourceControl() as never,
    );

    await expect(coordinator.prepare(startRequest())).rejects.toThrow('commit failed');
    expect(sendMessage).not.toHaveBeenCalled();
  });

  it('replays the same durable pending kickoff and binding without dispatching or auditing it again', async () => {
    const seed = await createFactoryStorageForTests();
    const storage = seed.workItems;
    const { controller, sendMessage } = makeController();
    const filings: unknown[] = [];
    const coordinator = new FactoryStartCoordinator(
      controller as never,
      storage,
      undefined,
      makeSourceControl() as never,
      undefined,
      undefined,
      undefined,
      event => {
        filings.push(event);
      },
    );
    const input = startRequest();

    const first = await coordinator.prepare(input);
    const replay = await coordinator.prepare(input);

    await coordinator.prepare(startRequest({ id: first.workItemId, kickoffKey: 'existing-card' }));
    expect(filings).toEqual([expect.objectContaining({ workItemId: first.workItemId, source: 'github-issue' })]);
    expect(replay).toMatchObject({ workItemId: first.workItemId, bindingId: first.bindingId, replayed: true });
    expect((await storage.listPendingStarts('org-1', PROJECT_ID))[0]).toMatchObject({ status: 'sent' });
    expect(sendMessage).not.toHaveBeenCalled();
    expect(await storage.listRunBindings('org-1', PROJECT_ID)).toHaveLength(2);
    expect((await seed.audit.list({ orgId: 'org-1', factoryProjectId: PROJECT_ID })).events).toEqual([]);
  });

  it('revokes only the prior binding for the same item role', async () => {
    const storage = (await createFactoryStorageForTests()).workItems;
    const { controller } = makeController();
    const coordinator = new FactoryStartCoordinator(
      controller as never,
      storage,
      undefined,
      makeSourceControl() as never,
    );
    const first = await coordinator.prepare(startRequest());

    await coordinator.prepare(startRequest({ id: first.workItemId, kickoffKey: 'kickoff-2', role: 'work' }));
    const bindings = await storage.listRunBindings('org-1', PROJECT_ID, first.workItemId);
    expect(bindings.map(binding => binding.status).sort()).toEqual(['active', 'revoked']);
    expect(bindings.every(binding => binding.role === 'work')).toBe(true);
  });

  it('scopes kickoff idempotency to tenant and project', async () => {
    const storage = (await createFactoryStorageForTests()).workItems;
    const { controller } = makeController();
    const coordinator = new FactoryStartCoordinator(
      controller as never,
      storage,
      undefined,
      makeSourceControl() as never,
    );
    const first = await coordinator.prepare(startRequest());
    const second = await coordinator.prepare({
      ...startRequest({ sessionId: 'session-2' }),
      orgId: 'org-2',
      workItem: {
        ...startRequest().workItem,
        input: {
          ...startRequest().workItem.input,
          externalSource: { integrationId: 'github', type: 'issue' as const, externalId: '2' },
        },
      },
    });

    expect(second.replayed).toBe(false);
    expect(second.workItemId).not.toBe(first.workItemId);
    expect(await storage.listPendingStarts('org-1', PROJECT_ID)).toHaveLength(1);
    expect(await storage.listPendingStarts('org-2', PROJECT_ID)).toHaveLength(1);
  });
});
