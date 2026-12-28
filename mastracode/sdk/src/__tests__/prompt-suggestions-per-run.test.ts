import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { LLMock } from '@copilotkit/aimock';
import { EventEmitterPubSub } from '@mastra/core/events';
import { RequestContext } from '@mastra/core/request-context';
import { LibSQLStore } from '@mastra/libsql';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createMastraCode } from '../index.js';

vi.setConfig({ testTimeout: 60_000 });

const MODEL = 'anthropic/claude-opus-5.5';
const SUGGESTION = 'Now add a test for it';

let directory: string;
let mock: LLMock;
let stop: (() => Promise<void> | void) | undefined;

beforeEach(async () => {
  directory = mkdtempSync(path.join(tmpdir(), 'mastracode-prompt-suggestions-'));
  mock = new LLMock({ port: 0 });
  await mock.start();
  mock.on({ model: /haiku/ }, { content: SUGGESTION });
  mock.on({ model: /opus/ }, { content: 'Done.' });
  vi.stubEnv('ANTHROPIC_BASE_URL', `${mock.url.replace(/\/+$/, '')}/v1`);
  vi.stubEnv('ANTHROPIC_API_KEY', 'test-key');
  vi.stubEnv('MASTRA_APP_DATA_DIR', path.join(directory, 'app-data'));
  vi.stubEnv('MASTRACODE_DISABLE_UNIX_SOCKET_PUBSUB', '1');
  vi.stubEnv('MASTRACODE_DISABLE_OBSERVATIONAL_MEMORY', '1');
});

afterEach(async () => {
  await stop?.();
  stop = undefined;
  await mock.stop();
  vi.unstubAllEnvs();
  rmSync(directory, { recursive: true, force: true });
});

// Factory runs its sessions on the evented engine, where the end of a run reads a stored copy of its request context.
it.each(['default', 'evented'] as const)(
  'on the %s engine, only the runs the host picks from their request context suggest a next prompt',
  async engine => {
    const settingsPath = path.join(directory, 'settings.json');
    writeFileSync(
      settingsPath,
      JSON.stringify({
        onboarding: { skippedAt: '2026-01-01T00:00:00.000Z', version: 1 },
        models: { activeModelPackId: null, modeDefaults: { build: MODEL, plan: MODEL, fast: MODEL } },
      }),
    );
    const code = await createMastraCode({
      cwd: directory,
      homeDir: directory,
      configDir: '.mastracode-test',
      settingsPath,
      storage: new LibSQLStore({ id: 'prompt-suggestions', url: `file:${path.join(directory, 'mastra.db')}` }),
      storageBackend: 'libsql',
      pubsub: new EventEmitterPubSub(),
      disableMcp: true,
      disableHooks: true,
      disableEnvFile: true,
      disablePlugins: true,
      disableGithubSignals: true,
      createInitialThread: false,
      ...(engine === 'evented' ? { agentEngine: 'evented' as const } : {}),
      promptSuggestions: ({ requestContext }) => requestContext.get('watched') === true,
    });
    stop = () => code.controller.shutdown?.();
    const suggestionCalls = () =>
      mock
        .getRequests()
        .map(request => JSON.stringify(request.body))
        .filter(body => body.includes('You predict the next message a user will send'));
    // Each run gets its own session: a new run on a thread cancels the suggestion of the one before.
    const reply = async (sessionId: string, content: string, watched: boolean) => {
      const session = await code.controller.createSession({ id: sessionId, resourceId: sessionId });
      const suggestions: string[] = [];
      session.subscribe(event => {
        if (event.type === 'prompt_suggestion') suggestions.push(event.text);
      });
      const requestContext = new RequestContext();
      if (watched) requestContext.set('watched', true);
      await session.sendMessage({ content, requestContext });
      await vi.waitFor(() => expect(session.run.isRunning()).toBe(false), { timeout: 30_000 });
      return suggestions;
    };

    const unwatched = await reply('session-a', 'Nobody watches this run.', false);
    const watched = await reply('session-b', 'Somebody watches this run.', true);
    await vi.waitFor(() => expect(watched).toEqual([SUGGESTION]), { timeout: 30_000 });

    // The unwatched run ended first, so a suggestion of its own would have been asked for by now.
    expect(unwatched).toEqual([]);
    expect(suggestionCalls()).toEqual([expect.stringContaining('Somebody watches this run.')]);
  },
);
