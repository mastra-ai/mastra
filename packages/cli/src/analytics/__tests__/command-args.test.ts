import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { gunzipSync } from 'node:zlib';

import {
  __setTelemetryTransportForTests,
  resetTelemetryIdentityForTests,
  shutdownTelemetry,
} from '@mastra/core/telemetry';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { initProject } from '../../commands/actions/init-project';
import { startProject } from '../../commands/actions/start-project';
import { PosthogAnalytics } from '../index';

const API_KEY = 'test-llm-api-key';

const mocks = vi.hoisted(() => ({
  analytics: undefined as unknown,
  init: vi.fn(),
  interactivePrompt: vi.fn(),
  start: vi.fn(),
}));

vi.mock('../..', () => ({
  get analytics() {
    return mocks.analytics;
  },
  origin: undefined,
}));
vi.mock('../../commands/init/init', () => ({ init: mocks.init }));
vi.mock('../../commands/init/utils', () => ({
  checkAndInstallCoreDeps: vi.fn(),
  checkForPkgJson: vi.fn(),
  interactivePrompt: mocks.interactivePrompt,
}));
vi.mock('../../commands/start', () => ({ start: mocks.start }));
vi.mock('../../commands/utils', async importOriginal => ({
  ...(await importOriginal<object>()),
  getVersionTag: async () => 'latest',
  isGitInitialized: async () => true,
}));

/** What PostHog would have received, over a real socket. */
let received: string[] = [];
let server: Server;
let analytics: PosthogAnalytics;
let home: string;

beforeAll(async () => {
  server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', chunk => chunks.push(chunk));
    req.on('end', () => {
      const body = Buffer.concat(chunks);
      received.push((req.headers['content-encoding'] === 'gzip' ? gunzipSync(body) : body).toString());
      res.setHeader('content-type', 'application/json').end('{"status":1}');
    });
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
});

afterAll(() => new Promise(resolve => server.close(resolve)));

beforeEach(() => {
  home = mkdtempSync(path.join(os.tmpdir(), 'mastra-cli-analytics-home-'));
  vi.stubEnv('HOME', home);
  vi.stubEnv('MASTRA_TELEMETRY_DISABLED', '');
  received = [];
  const { port } = server.address() as AddressInfo;
  __setTelemetryTransportForTests({ host: `http://127.0.0.1:${port}` });
  resetTelemetryIdentityForTests();
  analytics = new PosthogAnalytics({ version: 'test-version' });
  mocks.analytics = analytics;
});

afterEach(async () => {
  await shutdownTelemetry(1000);
  __setTelemetryTransportForTests();
  resetTelemetryIdentityForTests();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true });
});

async function commandEvents() {
  await analytics.shutdown();
  return received
    .flatMap(body => JSON.parse(body).batch as { event: string; properties: Record<string, unknown> }[])
    .filter(({ event }) => event === 'cli_command')
    .map(({ properties }) => properties);
}

describe('command analytics', () => {
  it('reports the options of `mastra init` without the API key, paths or project name', async () => {
    await initProject({
      dir: 'private-dir',
      components: ['agents'],
      llm: 'openai',
      llmApiKey: API_KEY,
      example: false,
      observabilityProject: 'private-project',
    });

    // The command itself still gets the key.
    expect(mocks.init).toHaveBeenCalledWith(expect.objectContaining({ llmApiKey: API_KEY }));
    const events = await commandEvents();
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ command: 'init', status: 'success' });
    expect(events[0]!.args).toEqual({ components: ['agents'], llm: 'openai', example: false });
    expect(received.join()).not.toMatch(/test-llm-api-key|private-/);
  });

  it('does not report an API key entered at the `mastra init` prompt', async () => {
    mocks.interactivePrompt.mockResolvedValue({ llmProvider: 'openai', llmApiKey: API_KEY });

    await initProject({});

    expect(mocks.init).toHaveBeenCalledWith(expect.objectContaining({ llmApiKey: API_KEY }));
    expect(await commandEvents()).toHaveLength(1);
    expect(received.join()).not.toContain(API_KEY);
  });

  it('does not report the custom Node.js arguments of `mastra start`', async () => {
    await startProject({ dir: 'out', customArgs: `--token=${API_KEY}` });

    expect(mocks.start).toHaveBeenCalledWith(expect.objectContaining({ customArgs: [`--token=${API_KEY}`] }));
    const events = await commandEvents();
    expect(events[0]!.args).toEqual({ dir: true });
    expect(received.join()).not.toContain(API_KEY);
  });

  it('only sends known options when a command passes all of its options', async () => {
    const options = { debug: true, llmApiKey: API_KEY };

    // @ts-expect-error `llmApiKey` is not a known analytics option
    analytics.trackCommand({ command: 'future', args: { ...options } });

    const events = await commandEvents();
    expect(events[0]!.args).toEqual({ debug: true });
    expect(received.join()).not.toContain(API_KEY);
  });

  it('sends whether path options were given, not the paths', async () => {
    analytics.trackCommand({
      command: 'build',
      args: {
        dir: '/Users/jane.doe/clients/acme/src',
        root: '/Users/jane.doe/clients/acme',
        envFile: '.env.acme',
        env: '',
      },
    });

    const events = await commandEvents();
    expect(events[0]!.args).toEqual({ dir: true, root: true, envFile: true, env: false });
    expect(received.join()).not.toMatch(/jane\.doe|acme/);
  });

  it.each([
    [Object.assign(new Error('ENOENT: no such file, open /Users/jane.doe/acme/.env'), { code: 'ENOENT' }), 'ENOENT'],
    [new TypeError('Could not fetch https://user:KEY@git.test/jane.doe/acme'), 'TypeError'],
    [Object.assign(new Error('Failed in /Users/jane.doe/acme'), { code: '/Users/jane.doe' }), 'Error'],
    ['Failed in /Users/jane.doe/acme', 'string'],
  ])('reports only the error code or class for %s', async (error, reported) => {
    await expect(
      analytics.trackCommandExecution({ command: 'build', args: {}, execution: () => Promise.reject(error) }),
    ).rejects.toBe(error);

    const events = await commandEvents();
    expect(events[0]).toMatchObject({ status: 'error', error: reported });
    expect(received.join()).not.toMatch(/jane\.doe|acme|KEY/);
  });
});
