import { legacyModelPackSet } from '@internal/factory-contract';
import type { ModelPack, ModelPackSet, StoredModelSelection } from '@internal/factory-contract';
import { RequestContext } from '@mastra/core/request-context';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { defineBoard } from '../boards/define-board.js';
import { toBoardSource } from '../boards/project-boards.js';
import { boardRegistryOf } from '../boards/registry.js';
import { commitDecisions } from '../boards/test-utils.js';
import type { FactoryModelScope } from '../storage/domains/projects/base.js';
import { createFactoryStorageForTests } from '../storage/test-utils.js';
import { createSourceControlSessionLookup } from './factory-session.js';
import { resolveRoutedModelDefaults, resolveSessionModelRoute } from './routed-model-defaults.js';
import type { RoutedModelDefaults } from './routed-model-defaults.js';

function contextFor(controller: Record<string, unknown> | undefined, userId: string | null = 'owner') {
  const requestContext = new RequestContext();
  if (userId) requestContext.set('user', { workosId: userId, organizationId: 'org-1' });
  if (controller) requestContext.set('controller', controller);
  return requestContext;
}

const thinkingLevel = async (pending: Promise<RoutedModelDefaults>) => (await pending).thinkingLevel;

const factoryPack: ModelPack = {
  id: 'factory-build',
  name: 'Build',
  models: [
    { modelId: 'deepseek/deepseek-flash', thinkingLevel: 'low' },
    { modelId: 'openai/gpt-5.6-sol', thinkingLevel: 'high' },
    { modelId: 'google/gemini-3.8-flash', thinkingLevel: 'medium' },
  ],
};
const factoryPacks: ModelPackSet = { modelPacks: [factoryPack], defaultModelPackId: 'factory-build' };
const ownerPack: ModelPack = {
  id: 'owner-build',
  name: 'Mine',
  models: [
    { modelId: 'anthropic/claude-opus-4-6', thinkingLevel: 'high' },
    { modelId: 'anthropic/claude-sonnet-4-6', thinkingLevel: 'medium' },
  ],
};
const noPacks: ModelPackSet = { modelPacks: [], defaultModelPackId: null };

async function setup(
  modelScope: FactoryModelScope = 'hybrid',
  { withSourceSession = true, ownerLevel = 'high' as 'high' | null } = {},
) {
  const seed = await createFactoryStorageForTests();
  const created = await seed.projects.create({
    orgId: 'org-1',
    userId: 'owner',
    input: { name: 'Billing', modelScope, defaultModelId: 'deepseek/deepseek-flash' },
  });
  const project = (await seed.projects.update({
    orgId: 'org-1',
    id: created.id,
    input: { modelPackSet: factoryPacks },
  }))!;
  const sourceControl = seed.sourceControl.forIntegration('github');
  if (withSourceSession) {
    const installation = await sourceControl.installations.upsert({
      orgId: 'org-1',
      connectedByUserId: 'owner',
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
      createdByUserId: 'owner',
    });
    const projectRepository = await sourceControl.projectRepositories.link({
      orgId: 'org-1',
      connectionId: connection.id,
      repositoryId: repository.id,
    });
    await sourceControl.sessions.create({
      orgId: 'org-1',
      userId: 'owner',
      factoryProjectId: project.id,
      projectRepositoryId: projectRepository.id,
      sessionId: 'session-1',
      branch: 'test',
      baseBranch: 'main',
      visibility: 'org',
    });
  }
  if (ownerLevel) {
    await seed.modelDefaults.setModelPacks({
      orgId: 'org-1',
      userId: 'owner',
      modelPacks: [ownerPack],
      defaultModelPackId: ownerPack.id,
    });
  } else {
    await seed.modelDefaults.set({ orgId: 'org-1', userId: 'owner', modelId: 'anthropic/claude-opus-4-6' });
  }
  await seed.modelDefaults.setModelPacks({
    orgId: 'org-1',
    userId: 'viewer',
    ...legacyModelPackSet('openai/gpt-5.5', 'max'),
  });
  const deps = {
    projects: seed.projects,
    sourceControl: createSourceControlSessionLookup([sourceControl]),
    workItems: seed.workItems,
    modelDefaults: seed.modelDefaults,
  };
  const bindRunThread = () =>
    seed.workItems.prepareRunStart({
      orgId: 'org-1',
      userId: 'owner',
      factoryProjectId: project.id,
      workItem: {
        input: {
          title: 'Task',
          stages: ['intake'],
          sessions: {},
          metadata: {},
          externalSource: { integrationId: 'github', type: 'issue', externalId: '1' },
        },
      },
      role: 'work',
      session: { sessionId: 'session-1', branch: 'test', threadId: 'run-thread' },
      resourceId: 'session-1',
      kickoffKey: 'run-1',
      kickoffMessage: null,
    });
  const resolveDefaults = (threadId: string) =>
    resolveRoutedModelDefaults(contextFor({ sessionId: 'session-1', resourceId: 'session-1', threadId }), deps);
  const resolve = (threadId: string) => thinkingLevel(resolveDefaults(threadId));
  return { project, deps, bindRunThread, resolve, resolveDefaults };
}

afterEach(() => vi.restoreAllMocks());

describe('resolveRoutedModelDefaults', () => {
  it("starts a hybrid chat at the session owner's personal level", async () => {
    const { resolve } = await setup('hybrid');
    expect(await resolve('chat-thread')).toBe('high');
  });

  it('starts a hybrid work-item run at the Factory level', async () => {
    const { resolve, bindRunThread } = await setup('hybrid');
    await bindRunThread();
    expect(await resolve('run-thread')).toBe('low');
  });

  it("starts a user-scoped work-item run at the owner's personal level", async () => {
    const { resolve, bindRunThread } = await setup('user');
    await bindRunThread();
    expect(await resolve('run-thread')).toBe('high');
  });

  it('starts a chat on Factory routing at the Factory level', async () => {
    const { resolve } = await setup('factory');
    expect(await resolve('chat-thread')).toBe('low');
  });

  it("routes a personally routed chat to the owner's personal packs", async () => {
    const { resolveDefaults } = await setup('hybrid');
    expect((await resolveDefaults('chat-thread')).modelPackSet).toEqual({
      modelPacks: [ownerPack],
      defaultModelPackId: 'owner-build',
    });
  });

  it("routes a Factory-routed work-item run to the Factory's packs", async () => {
    const { resolveDefaults, bindRunThread } = await setup('hybrid');
    await bindRunThread();
    expect((await resolveDefaults('run-thread')).modelPackSet).toEqual(factoryPacks);
  });

  it.each(['user', 'hybrid'] as const)(
    'starts a %s-routed chat at medium, never the Factory level, when the owner set no personal level',
    async modelScope => {
      const { resolve } = await setup(modelScope, { ownerLevel: null });
      expect(await resolve('chat-thread')).toBe('medium');
    },
  );

  it("starts a session under the user's own resource at their level, else at medium", async () => {
    const { project, deps } = await setup('hybrid', { withSourceSession: false });
    const ownResource = (userId: string) =>
      contextFor(
        { sessionId: 'session-2', resourceId: userId, getState: () => ({ factoryProjectId: project.id }) },
        userId,
      );
    expect(await thinkingLevel(resolveRoutedModelDefaults(ownResource('viewer'), deps))).toBe('max');
    expect(await thinkingLevel(resolveRoutedModelDefaults(ownResource('user-1'), deps))).toBe('medium');
  });

  it("starts a Factory-page chat at the viewer's level on personal routing", async () => {
    const { project, deps } = await setup('hybrid', { withSourceSession: false });
    const page = contextFor({ sessionId: project.id, resourceId: project.id }, 'viewer');
    expect(await resolveRoutedModelDefaults(page, deps)).toEqual({
      thinkingLevel: 'max',
      modelPackSet: {
        modelPacks: [{ id: 'default', name: 'Default', models: [{ modelId: 'openai/gpt-5.5', thinkingLevel: 'max' }] }],
        defaultModelPackId: 'default',
      },
    });
  });

  it('starts a Factory-page chat at the Factory level on Factory routing', async () => {
    const { project, deps } = await setup('factory', { withSourceSession: false });
    const page = contextFor({ sessionId: project.id, resourceId: project.id }, 'viewer');
    expect(await thinkingLevel(resolveRoutedModelDefaults(page, deps))).toBe('low');
  });

  it('uses the Factory level when no user is signed in', async () => {
    const { deps } = await setup('hybrid');
    const unsigned = contextFor({ sessionId: 'session-1', resourceId: 'session-1', threadId: 'chat-thread' }, null);
    expect(await thinkingLevel(resolveRoutedModelDefaults(unsigned, deps))).toBe('low');
  });

  it("starts a personal-routed chat at medium with no packs when the personal defaults can't be read", async () => {
    const { deps } = await setup('hybrid');
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const failing = {
      ...deps,
      modelDefaults: {
        ensureReady: async () => {
          throw new Error('model defaults init failed');
        },
        get: deps.modelDefaults.get.bind(deps.modelDefaults),
      },
    };
    const chat = contextFor({ sessionId: 'session-1', resourceId: 'session-1', threadId: 'chat-thread' });
    expect(await resolveRoutedModelDefaults(chat, failing)).toEqual({ thinkingLevel: 'medium', modelPackSet: noPacks });
  });

  it('uses medium and no packs outside any Factory and when the lookup fails', async () => {
    const { deps } = await setup('hybrid', { withSourceSession: false });
    const unrouted = { thinkingLevel: 'medium', modelPackSet: noPacks };
    expect(await resolveRoutedModelDefaults(undefined, deps)).toEqual(unrouted);
    expect(await resolveRoutedModelDefaults(contextFor(undefined), deps)).toEqual(unrouted);
    expect(await resolveRoutedModelDefaults(contextFor({ sessionId: 'user-1', resourceId: 'user-1' }), deps)).toEqual(
      unrouted,
    );

    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const failing = {
      ...deps,
      sourceControl: {
        getBySessionId: async () => {
          throw new Error('domain not ready');
        },
      },
    };
    expect(
      await resolveRoutedModelDefaults(contextFor({ sessionId: 'session-1', resourceId: 'session-1' }), failing),
    ).toEqual(unrouted);
    expect(warn).toHaveBeenCalled();
  });
});

describe('resolveSessionModelRoute', () => {
  const reviewPack: ModelPack = {
    id: 'factory-review',
    name: 'Review',
    models: [
      { modelId: 'anthropic/claude-opus-5.5', thinkingLevel: 'medium' },
      { modelId: 'openai/gpt-5.6-sol', thinkingLevel: 'xhigh' },
    ],
  };

  async function routeSetup() {
    const { project, deps } = await setup('factory');
    await deps.projects.update({
      orgId: 'org-1',
      id: project.id,
      input: { modelPackSet: { modelPacks: [factoryPack, reviewPack], defaultModelPackId: factoryPack.id } },
    });
    const settings = new Map<string, unknown>();
    const route = (modelId: string) =>
      resolveSessionModelRoute(
        contextFor({
          sessionId: 'session-1',
          resourceId: 'session-1',
          threadId: 'chat-thread',
          session: { modelId },
          getThreadSetting: async (key: string) => settings.get(key),
          setThreadSetting: async ({ key, value }: { key: string; value: unknown }) => {
            settings.set(key, value);
          },
        }),
        deps,
      );
    const select = (selection: StoredModelSelection) => settings.set('factoryModelSelection', selection);
    return { project, deps, settings, route, select };
  }

  it('runs the default pack for an unset session on its first model and records the default selection', async () => {
    const { route, settings } = await routeSetup();
    expect(await route('deepseek/deepseek-flash')).toEqual(factoryPack.models);
    expect(settings.get('factoryModelSelection')).toEqual({ kind: 'default' });
  });

  it('runs the exact model for an unset session on another model and records it', async () => {
    const { route, settings } = await routeSetup();
    expect(await route('openai/gpt-5.5')).toEqual([]);
    expect(settings.get('factoryModelSelection')).toEqual({ kind: 'model' });
  });

  it('runs the picked pack in order whatever model the session shows', async () => {
    const { route, select } = await routeSetup();
    select({ kind: 'pack', packId: 'factory-review' });
    expect(await route('openai/gpt-5.5')).toEqual(reviewPack.models);
  });

  it('runs the default pack when the picked pack was deleted', async () => {
    const { route, select } = await routeSetup();
    select({ kind: 'pack', packId: 'deleted' });
    expect(await route('openai/gpt-5.5')).toEqual(factoryPack.models);
  });

  it("follows an edit to the picked pack's first model on the next request", async () => {
    const { project, deps, route, select } = await routeSetup();
    select({ kind: 'pack', packId: 'factory-review' });
    const edited: ModelPack = {
      ...reviewPack,
      models: [{ modelId: 'moonshot/kimi-k3', thinkingLevel: 'high' }, ...reviewPack.models],
    };
    await deps.projects.update({
      orgId: 'org-1',
      id: project.id,
      input: { modelPackSet: { modelPacks: [factoryPack, edited], defaultModelPackId: factoryPack.id } },
    });
    expect(await route('anthropic/claude-opus-5.5')).toEqual(edited.models);
  });

  describe('on the thread of a run working a card', () => {
    // Build and Review share the `work` context, so one session works the card in both.
    const board = defineBoard({
      id: 'work',
      name: 'Work',
      initialPhase: 'intake',
      phases: {
        intake: { name: 'Intake', kind: 'resting', nextPhases: ['triage', 'build', 'review', 'polish', 'audit'] },
        triage: {
          name: 'Triage',
          kind: 'working',
          runner: { context: 'triage', model: { kind: 'pack', packId: 'factory-review' } },
          nextPhases: ['build'],
        },
        build: {
          name: 'Build',
          kind: 'working',
          runner: { context: 'work', model: { kind: 'pack', packId: 'factory-review' } },
          nextPhases: ['review'],
        },
        polish: {
          name: 'Polish',
          kind: 'working',
          runner: { context: 'work', model: { kind: 'model', modelId: 'openai/gpt-5-mini', thinkingLevel: 'low' } },
          nextPhases: ['done'],
        },
        // Another agent runs on its own models: the phase model configures the code agent only.
        audit: {
          name: 'Audit',
          kind: 'working',
          runner: { context: 'work', agentId: 'support-agent', model: { kind: 'pack', packId: 'factory-review' } },
          nextPhases: ['done'],
        },
        review: { name: 'Review', kind: 'working', runner: { context: 'work' }, nextPhases: ['done'] },
        done: { name: 'Done', kind: 'terminal' },
      },
    });

    async function runSetup(
      modelScope: FactoryModelScope = 'factory',
      boards = toBoardSource(boardRegistryOf([board])),
    ) {
      const { project, deps, bindRunThread } = await setup(modelScope);
      const packs = { modelPacks: [factoryPack, reviewPack], defaultModelPackId: factoryPack.id };
      await deps.projects.update({ orgId: 'org-1', id: project.id, input: { modelPackSet: packs } });
      const { item, binding } = await bindRunThread();
      const settings = new Map<string, unknown>([['factoryModelSelection', { kind: 'default' }]]);
      const moveTo = (stage: string) =>
        commitDecisions(deps.workItems, { factoryProjectId: project.id, workItemId: item.id, stage, decisions: [] });
      // Each run resolves its model under its own request context.
      const route = (userId: string | null = 'owner') =>
        resolveSessionModelRoute(
          contextFor(
            {
              sessionId: 'session-1',
              resourceId: 'session-1',
              threadId: 'run-thread',
              session: { modelId: 'deepseek/deepseek-flash' },
              getState: () => ({ factoryProjectId: project.id }),
              getThreadSetting: async (key: string) => settings.get(key),
              setThreadSetting: async ({ key, value }: { key: string; value: unknown }) => {
                settings.set(key, value);
              },
            },
            userId,
          ),
          { ...deps, boards },
        );
      const select = (selection: StoredModelSelection) => settings.set('factoryModelSelection', selection);
      return { project, deps, binding, packs, moveTo, route, select };
    }

    it("runs the phase's pack in order while the card sits in that phase", async () => {
      const { moveTo, route } = await runSetup();
      await moveTo('build');
      expect(await route()).toEqual(reviewPack.models);
    });

    it("runs the phase's single model at its thinking level", async () => {
      const { moveTo, route } = await runSetup();
      await moveTo('polish');
      expect(await route()).toEqual([{ modelId: 'openai/gpt-5-mini', thinkingLevel: 'low' }]);
    });

    it('ignores the phase model where another agent works the phase', async () => {
      const { moveTo, route } = await runSetup();
      await moveTo('audit');
      expect(await route()).toEqual(factoryPack.models);
    });

    it('runs the default pack again once the card moves to a phase that names none, in the same session', async () => {
      const { moveTo, route } = await runSetup();
      await moveTo('build');
      expect(await route()).toEqual(reviewPack.models);
      await moveTo('review');
      expect(await route()).toEqual(factoryPack.models);
    });

    it('runs the default pack while the card rests or another context works it', async () => {
      const { moveTo, route } = await runSetup();
      expect(await route()).toEqual(factoryPack.models);
      await moveTo('triage');
      expect(await route()).toEqual(factoryPack.models);
    });

    it('keeps the pack or the model a person picked for the session over the phase pack', async () => {
      const { moveTo, route, select } = await runSetup();
      await moveTo('build');
      select({ kind: 'pack', packId: factoryPack.id });
      expect(await route()).toEqual(factoryPack.models);
      select({ kind: 'model' });
      expect(await route()).toEqual([]);
    });

    it('runs the default pack when the pack the phase names was deleted', async () => {
      const { project, deps, moveTo, route } = await runSetup();
      await moveTo('build');
      await deps.projects.update({
        orgId: 'org-1',
        id: project.id,
        input: { modelPackSet: { modelPacks: [factoryPack], defaultModelPackId: factoryPack.id } },
      });
      expect(await route()).toEqual(factoryPack.models);
    });

    it('follows the phase pack for a run with no signed-in user', async () => {
      const { moveTo, route } = await runSetup();
      await moveTo('build');
      expect(await route(null)).toEqual(reviewPack.models);
    });

    it("ignores the phase pack where runs route on each person's own packs", async () => {
      const { moveTo, route } = await runSetup('user');
      await moveTo('build');
      expect(await route()).toEqual(ownerPack.models);
      expect(await route(null)).toEqual(factoryPack.models);
    });

    it('stops following the phase once the run no longer holds the card', async () => {
      const { project, deps, binding, moveTo, route } = await runSetup();
      await moveTo('build');
      await deps.workItems.revokeRunBinding({
        orgId: 'org-1',
        factoryProjectId: project.id,
        bindingId: binding.id,
        revokedAt: new Date(),
      });
      expect(await route()).toEqual(factoryPack.models);
    });

    it('runs the default pack when the boards cannot be read', async () => {
      vi.spyOn(console, 'warn').mockImplementation(() => {});
      const unreadable = {
        ...toBoardSource(boardRegistryOf([board])),
        load: () => Promise.reject(new Error('boards are down')),
      };
      const { moveTo, route } = await runSetup('factory', unreadable);
      await moveTo('build');
      expect(await route()).toEqual(factoryPack.models);
    });
  });

  it("runs no route for an exact model even when it is the default pack's first model", async () => {
    const { route, select } = await routeSetup();
    select({ kind: 'model' });
    expect(await route('deepseek/deepseek-flash')).toEqual([]);
  });
});
