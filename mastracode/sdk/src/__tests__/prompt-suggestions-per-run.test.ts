import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { LLMock } from '@copilotkit/aimock';
import type { Session } from '@mastra/core/agent-controller';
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

// Factory runs its sessions on the evented engine, where another process can end a run.
it.each(['default', 'evented'] as const)(
  'on the %s engine, only replies to a person in the app suggest a next prompt',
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
      promptSuggestions: true,
    });
    stop = () => code.controller.shutdown?.();
    const suggestionCalls = () =>
      mock
        .getRequests()
        .map(request => JSON.stringify(request.body))
        .filter(body => body.includes('You predict the next message a user will send'));
    // Each run gets its own session: a new run on a thread cancels the suggestion of the one before.
    const runIn = async (sessionId: string, start: (session: Session) => Promise<unknown>) => {
      const session = await code.controller.createSession({ id: sessionId, resourceId: sessionId });
      const suggestions: string[] = [];
      let ended = false;
      session.subscribe(event => {
        if (event.type === 'prompt_suggestion') suggestions.push(event.text);
        if (event.type === 'agent_end') ended = true;
      });
      await start(session);
      await vi.waitFor(() => expect(ended).toBe(true), { timeout: 30_000 });
      return suggestions;
    };

    // As the Factory board starts a phase.
    const board = await runIn(
      'board',
      session =>
        session.sendSignal({
          type: 'reactive',
          tagName: 'skill',
          attributes: { name: 'factory-review' },
          contents: 'Review the change.',
        }).accepted,
    );
    const slack = await runIn('slack', session =>
      session.sendMessage({
        content: 'Asked in Slack.',
        requestContext: new RequestContext([['channel', { platform: 'slack' }]]),
      }),
    );
    const app = await runIn('app', session => session.sendMessage({ content: 'Asked in the app.' }));
    await vi.waitFor(() => expect(app).toEqual([SUGGESTION]), { timeout: 30_000 });

    // The other runs ended first, so suggestions of their own would have been asked for by now.
    expect({ board, slack }).toEqual({ board: [], slack: [] });
    expect(suggestionCalls()).toEqual([expect.stringContaining('Asked in the app.')]);
  },
);
