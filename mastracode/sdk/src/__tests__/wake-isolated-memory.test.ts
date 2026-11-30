import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { LLMock } from '@copilotkit/aimock';
import type { AgentControllerRequestContext } from '@mastra/core/agent-controller';
import { EventEmitterPubSub } from '@mastra/core/events';
import { dispatchDueNotifications } from '@mastra/core/notifications';
import { LibSQLStore } from '@mastra/libsql';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createMastraCode } from '../index.js';
import type { MastraCodeState } from '../schema.js';

vi.setConfig({ testTimeout: 60_000 });

const SESSION_ID = 'session-a';
const MODEL = 'gpt-5.4-mini';

let directory: string;
let mock: LLMock;
let wakes: Array<{ threadId: string; isolatedMemory: unknown }>;
let stops: Array<() => Promise<void> | void>;

beforeEach(async () => {
  directory = mkdtempSync(path.join(tmpdir(), 'mastracode-wake-isolated-'));
  mock = new LLMock({ port: 0 });
  mock.onMessage(/.*/, { content: 'Woke.' });
  await mock.start();
  vi.stubEnv('OPENAI_BASE_URL', `${mock.url.replace(/\/+$/, '')}/v1`);
  vi.stubEnv('OPENAI_API_KEY', 'test-key');
  vi.stubEnv('MASTRA_APP_DATA_DIR', path.join(directory, 'app-data'));
  vi.stubEnv('MASTRACODE_DISABLE_UNIX_SOCKET_PUBSUB', '1');
  vi.stubEnv('MASTRACODE_DISABLE_OBSERVATIONAL_MEMORY', '1');
  wakes = [];
  stops = [];
});

afterEach(async () => {
  for (const stop of stops.splice(0).reverse()) await stop();
  await mock.stop();
  vi.unstubAllEnvs();
  rmSync(directory, { recursive: true, force: true });
});

async function start() {
  const settingsPath = path.join(directory, 'settings.json');
  writeFileSync(
    settingsPath,
    JSON.stringify({
      onboarding: { skippedAt: '2026-01-01T00:00:00.000Z', version: 1 },
      models: { activeModelPackId: null, modeDefaults: { build: `openai/${MODEL}`, plan: `openai/${MODEL}` } },
    }),
  );
  const storage = new LibSQLStore({ id: 'wake-isolated', url: `file:${path.join(directory, 'mastra.db')}` });
  const code = await createMastraCode({
    cwd: directory,
    homeDir: directory,
    configDir: '.mastracode-test',
    settingsPath,
    storage,
    storageBackend: 'libsql',
    pubsub: new EventEmitterPubSub(),
    disableMcp: true,
    disableHooks: true,
    disableEnvFile: true,
    disablePlugins: true,
    disableGithubSignals: true,
    createInitialThread: false,
    prepareWakeRequestContext: async ({ requestContext, threadId }) => {
      const controller = requestContext.get('controller') as AgentControllerRequestContext<MastraCodeState>;
      wakes.push({ threadId, isolatedMemory: controller.state?.isolatedMemory });
    },
  });
  stops.push(() => code.controller.shutdown?.());
  const session = await code.controller.createSession({ id: SESSION_ID, resourceId: SESSION_ID, ownerId: 'owner' });
  return { code, storage, session };
}

async function wake({ code, storage }: Awaited<ReturnType<typeof start>>, threadId: string) {
  const notifications = (await storage.getStore('notifications'))!;
  await notifications.createNotification({
    agentId: code.codeAgent.id,
    resourceId: SESSION_ID,
    threadId,
    source: 'test',
    kind: 'message',
    summary: 'pick this back up',
    priority: 'high',
    deliverAt: new Date(Date.now() - 1_000),
  });
  const result = await dispatchDueNotifications({
    mastra: code.controller.getMastra()!,
    storage: notifications,
    resourceId: SESSION_ID,
  });
  expect(result.failed.map(failure => failure.error)).toEqual([]);
}

describe('waking a thread the session is not holding', () => {
  it('does not carry isolatedMemory from the active isolated thread into an ordinary thread', async () => {
    const started = await start();
    const { session } = started;
    const ordinary = await session.thread.create();
    const isolated = await session.thread.create();
    await session.state.set({ isolatedMemory: true });
    expect(session.thread.getId()).toBe(isolated.id);

    await wake(started, ordinary.id);

    expect(wakes).toEqual([{ threadId: ordinary.id, isolatedMemory: undefined }]);
  });

  it('keeps isolatedMemory for an isolated thread woken while an ordinary thread is active', async () => {
    const started = await start();
    const { session } = started;
    const isolated = await session.thread.create();
    await session.state.set({ isolatedMemory: true });
    const ordinary = await session.thread.create();
    expect(session.thread.getId()).toBe(ordinary.id);
    expect(session.state.get().isolatedMemory).toBeUndefined();

    await wake(started, isolated.id);

    expect(wakes).toEqual([{ threadId: isolated.id, isolatedMemory: true }]);
  });
});
