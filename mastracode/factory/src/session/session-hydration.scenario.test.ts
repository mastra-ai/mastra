import { resolveKnowledgeSessionScopes } from '@mastra/code-sdk/knowledge-scope';
import type { MastraCodeState } from '@mastra/code-sdk/schema';
import { Agent } from '@mastra/core/agent';
import { AgentController } from '@mastra/core/agent-controller';
import { InMemoryStore } from '@mastra/core/storage';
import { Workspace } from '@mastra/core/workspace';
import { describe, expect, it } from 'vitest';

import { createFactoryStorageForTests } from '../storage/test-utils.js';
import type { FactoryStorageTestSeed } from '../storage/test-utils.js';
import { registerSessionHydration } from './session-hydration.js';

async function mountController(
  storage = new InMemoryStore({ id: 'session-hydration' }),
  existingSeed?: FactoryStorageTestSeed,
) {
  const seed = existingSeed ?? (await createFactoryStorageForTests());
  const controller = new AgentController<MastraCodeState>({
    workspace: new Workspace({ name: 'test-workspace', skills: ['/tmp/test-skills'] }),
    id: 'code',
    storage,
    stateSchema: undefined,
    modes: [
      {
        id: 'build',
        name: 'Build',
        default: true,
        defaultModelId: 'openai/gpt-5.5',
        agent: new Agent({
          id: 'test-agent',
          name: 'test-agent',
          instructions: 'Test.',
          model: { id: 'openai/gpt-4o' },
        }),
      },
    ],
  });
  await controller.init();
  const project =
    (await seed.projects.list({ orgId: 'org-1' }))[0] ??
    (await seed.projects.create({ orgId: 'org-1', userId: 'user-1', input: { name: 'Personal models' } }));
  await seed.projects.update({ orgId: 'org-1', id: project.id, input: { modelScope: 'user' } });
  // The source-control row of a web user session in this project, as the create route writes it.
  const getBySessionId = async (sessionId: string) =>
    ({
      sessionId,
      orgId: 'org-1',
      userId: 'user-1',
      factoryProjectId: project.id,
      projectRepositoryId: 'repo-1',
    }) as never;
  registerSessionHydration(controller, {
    sourceControlSessions: { getBySessionId },
    projects: seed.projects,
    workItems: seed.workItems,
    modelDefaults: seed.modelDefaults,
  });
  return { seed, storage, controller, project };
}

describe('scenario: a Factory project user session is hydrated in production hook order', () => {
  it('starts a new session on its owner default model and names its project', async () => {
    const { seed, controller, project } = await mountController();
    await seed.modelDefaults.set({ orgId: 'org-1', userId: 'user-1', modelId: 'anthropic/claude-opus-4-6' });

    const session = await controller.createSession({ resourceId: 'session-1', ownerId: 'user-1' });

    expect(session.model.get()).toBe('anthropic/claude-opus-4-6');
    expect(session.state.get()).toMatchObject({
      factoryOrgId: 'org-1',
      factoryModelScope: 'user',
      factoryOwnerUserId: 'user-1',
      factoryProjectId: project.id,
      projectRepositoryId: 'repo-1',
    });
  });

  it('given the server restarts, when the session is rebuilt, then it keeps its project Knowledge scope and default model', async () => {
    const { seed, storage, controller } = await mountController();
    await seed.modelDefaults.set({ orgId: 'org-1', userId: 'user-1', modelId: 'anthropic/claude-opus-4-6' });
    const first = await controller.createSession({ resourceId: 'session-1', ownerId: 'user-1' });
    const threadId = first.thread.requireId();

    const restarted = await mountController(storage, seed);
    const rebuilt = await restarted.controller.createSession({ resourceId: 'session-1', ownerId: 'user-1', threadId });

    expect(rebuilt.model.get()).toBe('anthropic/claude-opus-4-6');
    expect(rebuilt.state.get()).toMatchObject({
      factoryOrgId: 'org-1',
      factoryModelScope: 'user',
      factoryProjectId: restarted.project.id,
    });
    expect(resolveKnowledgeSessionScopes(rebuilt.state.get())).toEqual({
      resolved: true,
      scopes: ['org:org-1', `project:${restarted.project.id}`],
    });
  });

  it('given a thread-agnostic request opens the session first, when the UI binds the conventional thread, then that thread runs the owner default in the project', async () => {
    const { seed, controller, project } = await mountController();
    await seed.modelDefaults.set({ orgId: 'org-1', userId: 'user-1', modelId: 'anthropic/claude-opus-4-6' });

    await controller.createSession({ resourceId: 'session-1', id: 'session-1', ownerId: 'code' });
    const session = await controller.createSession({
      resourceId: 'session-1',
      id: 'session-1',
      ownerId: 'code',
      threadId: 'session-1',
    });

    expect(session.thread.getId()).toBe('session-1');
    expect(session.model.get()).toBe('anthropic/claude-opus-4-6');
    expect(session.state.get()?.factoryProjectId).toBe(project.id);
  });
});
