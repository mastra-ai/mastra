import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { LLMock } from '@copilotkit/aimock';
import type { ChatCompletionRequest } from '@copilotkit/aimock';
import { EventEmitterPubSub } from '@mastra/core/events';
import { LibSQLStore } from '@mastra/libsql';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createMastraCode } from '../index.js';

vi.setConfig({ testTimeout: 60_000 });

const MODEL = 'gpt-5.4-mini';

let directory: string;
let mock: LLMock;
let requests: ChatCompletionRequest[];
let stops: Array<() => Promise<void> | void>;

beforeEach(async () => {
  directory = mkdtempSync(path.join(tmpdir(), 'mastracode-isolated-knowledge-'));
  mock = new LLMock({ port: 0 });
  requests = [];
  // The journal truncates large bodies, so keep each full request as the mock receives it.
  mock.onMessage(/.*/, request => {
    requests.push(request);
    return { content: 'Done.' };
  });
  await mock.start();
  vi.stubEnv('OPENAI_BASE_URL', `${mock.url.replace(/\/+$/, '')}/v1`);
  vi.stubEnv('OPENAI_API_KEY', 'test-key');
  vi.stubEnv('MASTRA_APP_DATA_DIR', path.join(directory, 'app-data'));
  vi.stubEnv('MASTRACODE_DISABLE_UNIX_SOCKET_PUBSUB', '1');
  vi.stubEnv('MASTRACODE_DISABLE_OBSERVATIONAL_MEMORY', '1');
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
  const code = await createMastraCode({
    cwd: directory,
    homeDir: directory,
    configDir: '.mastracode-test',
    settingsPath,
    storage: new LibSQLStore({ id: 'isolated-knowledge', url: `file:${path.join(directory, 'mastra.db')}` }),
    storageBackend: 'libsql',
    pubsub: new EventEmitterPubSub(),
    disableMcp: true,
    disableHooks: true,
    disableEnvFile: true,
    disablePlugins: true,
    disableGithubSignals: true,
    createInitialThread: false,
    knowledge: true,
  });
  stops.push(() => code.controller.shutdown?.());
  return code.controller.createSession({ id: 'session-a', resourceId: 'session-a', ownerId: 'owner' });
}

/** The model request of the latest turn: its tool names, and the rest of the request as text. */
function lastRequest() {
  const { tools = [], ...rest } = requests.at(-1)!;
  return { toolNames: tools.map(tool => tool.function.name), prompt: JSON.stringify(rest) };
}

describe('Knowledge on an isolated thread', () => {
  it('gives an ordinary thread the Knowledge tools and instructions, and an isolated thread neither', async () => {
    const session = await start();
    const send = async (content: string) => {
      await session.sendMessage({ content });
      await vi.waitFor(() => expect(session.run.isRunning()).toBe(false), { timeout: 30_000 });
    };

    await session.thread.create();
    await send('Hello from an ordinary thread.');
    const ordinary = lastRequest();
    expect(ordinary.toolNames).toContain('knowledge_search');
    expect(ordinary.prompt).toContain('knowledge_search');

    await session.thread.create();
    await session.state.set({ isolatedMemory: true });
    await send('Hello from an isolated thread.');
    const isolated = lastRequest();
    expect(isolated.toolNames.length).toBeGreaterThan(0);
    expect(isolated.toolNames.filter(name => name?.startsWith('knowledge_'))).toEqual([]);
    expect(isolated.prompt).not.toContain('knowledge_');
  });
});
