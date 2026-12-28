import { MODEL_FALLBACK_STATE_KEY } from '@mastra/code-sdk/model-fallback';
import { Agent } from '@mastra/core/agent';
import { AgentController } from '@mastra/core/agent-controller';
import { InMemoryStore } from '@mastra/core/storage';
import { describe, expect, it, vi } from 'vitest';

import { defineBoard } from '../boards/define-board.js';
import { boardRegistryOf } from '../boards/registry.js';
import { commitDecisions } from '../boards/test-utils.js';
import {
  factoryPack,
  SESSION_ID,
  setupSessionModelRoutes,
  viewerPack,
} from './__tests__/session-model-test-fixture.js';
import type { SessionModelApp } from './__tests__/session-model-test-fixture.js';
import type { ModelCatalog } from './config.js';

function liveSession({
  threadId = 'chat-thread',
  failSwitch = false,
}: { threadId?: string; failSwitch?: boolean } = {}) {
  const settings = new Map<string, unknown>();
  const switches: unknown[] = [];
  const session = {
    model: {
      get: () => '',
      switch: async (modelId: string, options?: { thinkingLevel?: string }) => {
        if (failSwitch) throw new Error('no credential for that model');
        switches.push({ modelId, thinkingLevel: options?.thinkingLevel });
      },
    },
    thread: {
      getId: () => threadId,
      getById: async (input: { threadId: string }) =>
        input.threadId === threadId ? { metadata: Object.fromEntries(settings) } : null,
      setSettingsOn: async ({ settings: values }: { threadId: string; settings: Record<string, unknown> }) => {
        for (const [key, value] of Object.entries(values)) {
          if (value === undefined) settings.delete(key);
          else settings.set(key, value);
        }
      },
    },
  };
  const getSession: NonNullable<ModelCatalog['getSession']> = async sessionId =>
    sessionId === SESSION_ID ? session : undefined;
  return { settings, switches, getSession };
}

/** A real controller session on an in-memory store, so a refused write goes through the controller's own write path. */
async function controllerSession(resourceId = 'resource') {
  const threadId = 'chat-thread';
  const storage = new InMemoryStore();
  const controller = new AgentController({
    id: 'code',
    storage,
    modes: [
      {
        id: 'build',
        name: 'Build',
        default: true,
        agent: new Agent({ id: 'agent', name: 'agent', instructions: 'test', model: 'openai/gpt-5-mini' }),
      },
    ],
  });
  const session = await controller.createSession({ id: SESSION_ID, resourceId, threadId });
  const memory = await storage.getStore('memory');
  if (!memory) throw new Error('The in-memory store has no memory domain');
  const getSession: NonNullable<ModelCatalog['getSession']> = async sessionId =>
    sessionId === SESSION_ID ? session : undefined;
  const metadata = async () => (await session.thread.getById({ threadId }))?.metadata ?? {};
  return { controller, session, memory, getSession, metadata };
}

const reviewPack = {
  id: 'factory-review',
  name: 'Review',
  models: [{ modelId: 'anthropic/claude-opus-4-6', thinkingLevel: 'high' as const }],
};
const boards = boardRegistryOf([
  defineBoard({
    id: 'work',
    name: 'Work',
    initialPhase: 'intake',
    phases: {
      intake: { name: 'Intake', kind: 'resting', nextPhases: ['build'] },
      build: { name: 'Build', kind: 'working', runner: { context: 'work' }, nextPhases: ['review'] },
      review: {
        name: 'Review',
        kind: 'working',
        runner: { context: 'work', model: { kind: 'pack', packId: reviewPack.id } },
        nextPhases: ['polish'],
      },
      polish: {
        name: 'Polish',
        kind: 'working',
        runner: { context: 'work', model: { kind: 'model', modelId: 'openai/gpt-5-mini', thinkingLevel: 'low' } },
        nextPhases: ['done'],
      },
      done: { name: 'Done', kind: 'terminal' },
    },
  }),
]);

const putSelection = (app: SessionModelApp, selection: unknown, address: Record<string, string> = {}) =>
  app.request('/web/config/session-model', {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ resourceId: SESSION_ID, threadId: 'chat-thread', ...address, selection }),
  });

const catalogSelection = async (app: SessionModelApp) =>
  (await (await app.request(`/web/config/models?resourceId=${SESSION_ID}&threadId=chat-thread`)).json()).modelSelection;

describe('PUT /web/config/session-model', () => {
  it("runs a live session on one of its owner's packs and reports that pack in the catalog", async () => {
    const live = liveSession();
    const { app } = await setupSessionModelRoutes('user', 'org', live.getSession);

    for (const notTheOwners of ['missing', viewerPack.id]) {
      const rejected = await putSelection(app, { kind: 'pack', packId: notTheOwners });
      expect(rejected.status).toBe(404);
      expect(await rejected.json()).toMatchObject({ error: 'model_pack_not_found', message: expect.any(String) });
    }
    expect(live.switches).toEqual([]);
    expect(live.settings.size).toBe(0);

    const chosen = await putSelection(app, { kind: 'pack', packId: 'owner-pack' });
    expect(chosen.status).toBe(200);
    expect(await chosen.json()).toEqual({ modelSelection: { kind: 'pack', packId: 'owner-pack' } });
    expect(live.settings.get('factoryModelSelection')).toEqual({ kind: 'pack', packId: 'owner-pack' });
    expect(live.switches).toEqual([{ modelId: 'anthropic/claude-opus-4-6', thinkingLevel: 'high' }]);
    expect(await catalogSelection(app)).toEqual({ kind: 'pack', packId: 'owner-pack' });
  });

  it('follows the default pack for the default selection', async () => {
    const live = liveSession();
    const { app } = await setupSessionModelRoutes('user', 'org', live.getSession);

    const chosen = await putSelection(app, { kind: 'default' });
    expect(await chosen.json()).toEqual({ modelSelection: { kind: 'pack', packId: 'owner-pack' } });
    expect(live.settings.get('factoryModelSelection')).toEqual({ kind: 'default' });
    expect(live.switches.at(-1)).toEqual({ modelId: 'anthropic/claude-opus-4-6', thinkingLevel: 'high' });
  });

  it("runs an exact model even when it is the default pack's first model", async () => {
    const live = liveSession();
    const { app } = await setupSessionModelRoutes('user', 'org', live.getSession);

    const chosen = await putSelection(app, {
      kind: 'model',
      modelId: 'anthropic/claude-opus-4-6',
      thinkingLevel: 'low',
    });
    expect(await chosen.json()).toEqual({ modelSelection: { kind: 'model' } });
    expect(live.settings.get('factoryModelSelection')).toEqual({ kind: 'model' });
    expect(live.switches).toEqual([{ modelId: 'anthropic/claude-opus-4-6', thinkingLevel: 'low' }]);
    expect(await catalogSelection(app)).toEqual({ kind: 'model' });
  });

  it('forgets the fallback the thread was running on, so the pick starts on its first model', async () => {
    const live = liveSession();
    live.settings.set(MODEL_FALLBACK_STATE_KEY, { toModelId: 'openai/gpt-5.6-sol' });
    const { app } = await setupSessionModelRoutes('user', 'org', live.getSession);

    const chosen = await putSelection(app, { kind: 'pack', packId: 'owner-pack' });

    expect(chosen.status).toBe(200);
    expect(live.settings.get(MODEL_FALLBACK_STATE_KEY)).toBeUndefined();
  });

  it('restores the previous selection and its fallback when the model switch fails', async () => {
    const live = liveSession({ failSwitch: true });
    live.settings.set('factoryModelSelection', { kind: 'model' });
    live.settings.set(MODEL_FALLBACK_STATE_KEY, { toModelId: 'openai/gpt-5.6-sol' });
    const { app } = await setupSessionModelRoutes('user', 'org', live.getSession);

    const failed = await putSelection(app, { kind: 'pack', packId: 'owner-pack' });
    expect(failed.status).toBe(500);
    expect(live.settings.get('factoryModelSelection')).toEqual({ kind: 'model' });
    expect(live.settings.get(MODEL_FALLBACK_STATE_KEY)).toEqual({ toModelId: 'openai/gpt-5.6-sol' });
  });

  it('fails the pick and keeps the previous pick and fallback when storage refuses the write', async () => {
    const live = await controllerSession();
    await live.session.thread.setSettingsOn({
      threadId: 'chat-thread',
      settings: {
        factoryModelSelection: { kind: 'model' },
        [MODEL_FALLBACK_STATE_KEY]: { toModelId: 'openai/gpt-5.6-sol' },
      },
    });
    const modelBefore = live.session.model.get();
    const { app } = await setupSessionModelRoutes('user', 'org', live.getSession);
    // Only the first write fails: storage recovers before the model switch saves.
    const refuse = vi.spyOn(live.memory, 'saveThread').mockRejectedValueOnce(new Error('Storage is unavailable'));

    const failed = await putSelection(app, { kind: 'pack', packId: 'owner-pack' });
    refuse.mockRestore();

    expect(failed.status).toBe(500);
    expect(await live.metadata()).toMatchObject({
      factoryModelSelection: { kind: 'model' },
      [MODEL_FALLBACK_STATE_KEY]: { toModelId: 'openai/gpt-5.6-sol' },
    });
    expect(live.session.model.get()).toBe(modelBefore);
  });

  it('refuses a session that is not running or runs another thread', async () => {
    const { app } = await setupSessionModelRoutes('user');
    const notRunning = await putSelection(app, { kind: 'default' });
    expect(notRunning.status).toBe(409);
    expect(await notRunning.json()).toMatchObject({ error: 'session_not_running', message: expect.any(String) });

    const live = liveSession({ threadId: 'other-thread' });
    const mismatched = await setupSessionModelRoutes('user', 'org', live.getSession);
    const response = await putSelection(mismatched.app, { kind: 'default' });
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ error: 'session_thread_mismatch', message: expect.any(String) });
    expect(live.switches).toEqual([]);
    expect(live.settings.size).toBe(0);
  });

  it('saves the pick on the stored thread when the session is not live on this server', async () => {
    const { controller, session, memory } = await controllerSession(SESSION_ID);
    await session.thread.setSettingsOn({
      threadId: 'chat-thread',
      settings: {
        factorySessionId: SESSION_ID,
        [MODEL_FALLBACK_STATE_KEY]: { toModelId: 'openai/gpt-5.6-sol' },
      },
    });
    await controller.deleteSession({ sessionId: SESSION_ID });
    const setThreadModel = vi.spyOn(controller, 'setThreadModel');
    const { app } = await setupSessionModelRoutes('user', 'org', undefined, true, undefined, controller);

    const chosen = await putSelection(app, { kind: 'pack', packId: 'owner-pack' });

    expect(chosen.status).toBe(200);
    expect(await setThreadModel.mock.results[0]?.value).toEqual({ live: false });
    const saved = (await memory.getThreadById({ threadId: 'chat-thread' }))?.metadata;
    expect(saved).toMatchObject({
      factoryModelSelection: { kind: 'pack', packId: 'owner-pack' },
      currentModelId: 'anthropic/claude-opus-4-6',
      thinkingLevel: 'high',
    });
    expect(saved).not.toHaveProperty(MODEL_FALLBACK_STATE_KEY);
    expect(await catalogSelection(app)).toEqual({ kind: 'pack', packId: 'owner-pack' });
  });

  it.each([
    ['is on another resource', 'someone-else'],
    ['only matches the session id by its resource', SESSION_ID],
  ])('refuses a stored thread that %s', async (_, resourceId) => {
    const { controller, metadata } = await controllerSession(resourceId);
    const before = await metadata();
    const { app } = await setupSessionModelRoutes('user', 'org', undefined, true, undefined, controller);

    const refused = await putSelection(
      app,
      { kind: 'pack', packId: 'owner-pack' },
      { sessionId: SESSION_ID, resourceId },
    );

    expect(refused.status).toBe(409);
    expect(await refused.json()).toMatchObject({ error: 'session_not_running' });
    expect(await metadata()).toEqual(before);
  });

  it('switches only the session named by the exact id the access guard checked', async () => {
    const live = liveSession();
    const { app } = await setupSessionModelRoutes('user', 'org', live.getSession);

    const padded = await putSelection(app, { kind: 'default' }, { resourceId: ` ${SESSION_ID} ` });
    expect(padded.ok).toBe(false);
    expect(live.switches).toEqual([]);
    expect(live.settings.size).toBe(0);
  });

  it("shows a run's session the pack of the phase its card sits in, and follows it for the default selection", async () => {
    const live = liveSession({ threadId: 'run-thread' });
    live.settings.set('factoryModelSelection', { kind: 'default' });
    const { app, seed, project, bind } = await setupSessionModelRoutes('hybrid', 'org', live.getSession, true, boards);
    await seed.projects.update({
      orgId: 'org-1',
      id: project.id,
      input: { modelPackSet: { modelPacks: [factoryPack, reviewPack], defaultModelPackId: factoryPack.id } },
    });
    const { item } = await bind();
    const moveTo = (stage: string) =>
      commitDecisions(seed.workItems, { factoryProjectId: project.id, workItemId: item.id, stage, decisions: [] });
    const shown = async () =>
      (await (await app.request(`/web/config/models?resourceId=${SESSION_ID}&threadId=run-thread`)).json())
        .modelSelection;

    await moveTo('build');
    expect(await shown()).toEqual({ kind: 'pack', packId: factoryPack.id });

    await moveTo('review');
    expect(await shown()).toEqual({ kind: 'pack', packId: reviewPack.id });
    const followed = await putSelection(app, { kind: 'default' }, { threadId: 'run-thread' });
    expect(await followed.json()).toEqual({ modelSelection: { kind: 'pack', packId: reviewPack.id } });
    expect(live.settings.get('factoryModelSelection')).toEqual({ kind: 'default' });
    expect(live.switches.at(-1)).toEqual({ modelId: 'anthropic/claude-opus-4-6', thinkingLevel: 'high' });

    await moveTo('polish');
    const phaseModel = { kind: 'model', modelId: 'openai/gpt-5-mini', thinkingLevel: 'low' };
    expect(await shown()).toEqual(phaseModel);
    const onModel = await putSelection(app, { kind: 'default' }, { threadId: 'run-thread' });
    expect(await onModel.json()).toEqual({ modelSelection: phaseModel });
    expect(live.settings.get('factoryModelSelection')).toEqual({ kind: 'default' });
    expect(live.switches.at(-1)).toEqual({ modelId: 'openai/gpt-5-mini', thinkingLevel: 'low' });

    const picked = await putSelection(app, { kind: 'pack', packId: factoryPack.id }, { threadId: 'run-thread' });
    expect(await picked.json()).toEqual({ modelSelection: { kind: 'pack', packId: factoryPack.id } });
    expect(await shown()).toEqual({ kind: 'pack', packId: factoryPack.id });
  });

  it('uses the pack set the run uses when auth is disabled', async () => {
    const live = liveSession();
    const { app } = await setupSessionModelRoutes('user', 'org', live.getSession, false);

    const catalog = await app.request(`/web/config/models?resourceId=${SESSION_ID}&threadId=chat-thread`);
    expect(await catalog.json()).toMatchObject({
      defaultModelPackId: 'factory-pack',
      modelSelection: { kind: 'model' },
    });

    const chosen = await putSelection(app, { kind: 'pack', packId: 'factory-pack' });
    expect(chosen.status).toBe(200);
    expect(await chosen.json()).toEqual({ modelSelection: { kind: 'pack', packId: 'factory-pack' } });
    expect(live.switches.at(-1)).toEqual({ modelId: 'deepseek/deepseek-flash', thinkingLevel: 'medium' });
  });
});
