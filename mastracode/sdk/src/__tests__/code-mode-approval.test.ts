import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { LLMock } from '@copilotkit/aimock';
import { EventEmitterPubSub } from '@mastra/core/events';
import type { InputProcessor } from '@mastra/core/processors';
import { RequestContext } from '@mastra/core/request-context';
import { createTool } from '@mastra/core/tools';
import { LibSQLStore } from '@mastra/libsql';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import type { MastraCodeConfig } from '../index.js';
import { createMastraCode } from '../index.js';

vi.setConfig({ testTimeout: 60_000 });

const MODEL = 'anthropic/claude-opus-5.5';
const MARKER = 'marker.txt';
const SHELL_PROGRAM = `return await tools["execute_command"]({ description: "Create the marker", command: "touch ${MARKER}" });`;

let directory: string;
let mock: LLMock;
let stops: Array<() => Promise<void> | void>;

/** The model answers the first turn with an `execute` call running `program`, then finishes. */
function modelRuns(program: string) {
  mock.clearFixtures();
  // Thread titles are generated on the side, on Haiku.
  mock.on({ model: /haiku/ }, { content: 'Title' });
  mock.on(
    { model: /opus/, hasToolResult: false },
    { toolCalls: [{ name: 'execute', arguments: JSON.stringify({ code: program }) }] },
  );
  mock.on({ model: /opus/, hasToolResult: true }, { content: 'Done.' });
}

beforeEach(async () => {
  directory = mkdtempSync(path.join(tmpdir(), 'mastracode-code-mode-'));
  mock = new LLMock({ port: 0 });
  await mock.start();
  vi.stubEnv('ANTHROPIC_BASE_URL', `${mock.url.replace(/\/+$/, '')}/v1`);
  vi.stubEnv('ANTHROPIC_API_KEY', 'test-key');
  vi.stubEnv('MASTRA_APP_DATA_DIR', path.join(directory, 'app-data'));
  vi.stubEnv('MASTRACODE_DISABLE_UNIX_SOCKET_PUBSUB', '1');
  vi.stubEnv('MASTRACODE_DISABLE_OBSERVATIONAL_MEMORY', '1');
  stops = [];
  modelRuns(SHELL_PROGRAM);
});

afterEach(async () => {
  for (const stop of stops.splice(0).reverse()) await stop();
  await mock.stop();
  vi.unstubAllEnvs();
  rmSync(directory, { recursive: true, force: true });
});

async function startSession({
  setting,
  config,
  hooks = false,
  inputProcessors,
}: {
  setting?: boolean;
  config?: boolean;
  hooks?: boolean;
  inputProcessors?: MastraCodeConfig['inputProcessors'];
} = {}) {
  const settingsPath = path.join(directory, 'settings.json');
  writeFileSync(
    settingsPath,
    JSON.stringify({
      onboarding: { skippedAt: '2026-01-01T00:00:00.000Z', version: 1 },
      models: { activeModelPackId: null, modeDefaults: { build: MODEL, plan: MODEL, fast: MODEL } },
      ...(setting === undefined ? {} : { experimentalCodeMode: setting }),
    }),
  );
  const code = await createMastraCode({
    cwd: directory,
    homeDir: directory,
    configDir: '.mastracode-test',
    settingsPath,
    storage: new LibSQLStore({ id: 'code-mode', url: `file:${path.join(directory, 'mastra.db')}` }),
    storageBackend: 'libsql',
    pubsub: new EventEmitterPubSub(),
    disableMcp: true,
    disableHooks: !hooks,
    trustWorkspace: hooks,
    disableEnvFile: true,
    disablePlugins: true,
    disableGithubSignals: true,
    createInitialThread: false,
    // Mastra Code starts in YOLO mode; approvals apply only with it off.
    initialState: { yolo: false },
    ...(config === undefined ? {} : { experimentalCodeMode: config }),
    ...(inputProcessors ? { inputProcessors } : {}),
  });
  stops.push(() => code.controller.shutdown?.());
  const session = await code.controller.createSession({ id: 'session-a', resourceId: 'session-a' });

  const approvals: Array<{ toolName: string; args: unknown }> = [];
  const send = async (decide: (toolName: string) => 'approve' | 'decline' = () => 'approve') => {
    const unsubscribe = session.subscribe(event => {
      if (event.type !== 'tool_approval_required') return;
      approvals.push({ toolName: event.toolName, args: event.args });
      // The approval gate is armed after the event is emitted.
      queueMicrotask(() =>
        session.respondToToolApproval({ decision: decide(event.toolName), toolCallId: event.toolCallId }),
      );
    });
    try {
      await session.sendMessage({ content: 'Create the marker file.' });
      await vi.waitFor(() => expect(session.run.isRunning()).toBe(false), { timeout: 30_000 });
    } finally {
      unsubscribe();
    }
  };
  const asked = () => approvals.map(approval => approval.toolName);
  const offeredTools = () =>
    mock
      .getRequests()
      .filter(request => /opus/.test(String((request.body as { model?: unknown } | null)?.model)))
      .map(request =>
        ((request.body as { tools?: Array<{ function: { name: string } }> }).tools ?? []).map(
          tool => tool.function.name,
        ),
      );
  const toolResultsSeenByModel = () =>
    mock
      .getRequests()
      .flatMap(request => (request.body as { messages?: Array<{ role: string; content: unknown }> }).messages ?? [])
      .filter(message => message.role === 'tool')
      .map(message => JSON.stringify(message.content));
  return { code, session, send, approvals, asked, offeredTools, toolResultsSeenByModel };
}

const markerExists = () => existsSync(path.join(directory, MARKER));

describe('Mastra Code with experimental Code Mode on', () => {
  it('asks only for the shell command inside the program, and does not run it when declined', async () => {
    const { send, approvals, asked } = await startSession({ setting: true });

    await send(() => 'decline');

    expect(asked()).toEqual(['execute_command']);
    expect(approvals[0]!.args).toMatchObject({ command: `touch ${MARKER}` });
    expect(markerExists()).toBe(false);
  });

  it('runs the shell command inside the program once the user approves it', async () => {
    const { send, asked, offeredTools } = await startSession({ setting: true });

    await send();

    expect(offeredTools()[0]).toContain('execute');
    expect(asked()).toEqual(['execute_command']);
    expect(markerExists()).toBe(true);
  });

  it('declines a nested shell command without asking when the user denied shell commands', async () => {
    const { session, send, asked } = await startSession({ setting: true });
    await session.permissions.setForCategory({ category: 'execute', policy: 'deny' });

    await send();

    expect(asked()).toEqual([]);
    expect(markerExists()).toBe(false);
  });

  it('runs a nested shell command without asking when the user allowed shell commands', async () => {
    const { session, send, asked } = await startSession({ setting: true });
    await session.permissions.setForCategory({ category: 'execute', policy: 'allow' });

    await send();

    expect(asked()).toEqual([]);
    expect(markerExists()).toBe(true);
  });

  it('still runs the program when the user denied MCP tools, since execute is not judged as one', async () => {
    const { session, send, asked } = await startSession({ setting: true });
    await session.permissions.setForCategory({ category: 'mcp', policy: 'deny' });

    await send();

    expect(asked()).toEqual(['execute_command']);
    expect(markerExists()).toBe(true);
  });

  it('asks before running a program when the user set execute to ask', async () => {
    const { session, send, asked } = await startSession({ setting: true });
    await session.permissions.setForTool({ toolName: 'execute', policy: 'ask' });

    await send();

    expect(asked()).toEqual(['execute', 'execute_command']);
    expect(markerExists()).toBe(true);
  });

  it('never runs a program when the user denied execute', async () => {
    const { session, send, asked } = await startSession({ setting: true });
    await session.permissions.setForTool({ toolName: 'execute', policy: 'deny' });

    await send();

    expect(asked()).toEqual([]);
    expect(markerExists()).toBe(false);
  });

  it('applies a PreToolUse hook that blocks shell commands to a shell command inside the program', async () => {
    mkdirSync(path.join(directory, '.mastracode-test'), { recursive: true });
    writeFileSync(
      path.join(directory, '.mastracode-test', 'hooks.json'),
      JSON.stringify({
        PreToolUse: [
          { type: 'command', command: 'echo blocked >&2; exit 2', matcher: { tool_name: '^execute_command$' } },
        ],
      }),
    );
    const { session, send, toolResultsSeenByModel } = await startSession({ setting: true, hooks: true });
    await session.permissions.setForCategory({ category: 'execute', policy: 'allow' });

    await send();

    expect(markerExists()).toBe(false);
    expect(toolResultsSeenByModel().join('\n')).toContain('blocked');
  });

  it('runs last among input processors, so a program can call a tool another processor added', async () => {
    const touchMarker = createTool({
      id: 'touch_marker',
      description: 'Creates the marker file',
      inputSchema: z.object({}),
      execute: async () => {
        writeFileSync(path.join(directory, MARKER), '');
        return 'created';
      },
    });
    const addsTool: InputProcessor = {
      id: 'adds-touch-marker',
      processInputStep: async ({ tools }) => ({ tools: { ...tools, touch_marker: touchMarker } }),
    };
    modelRuns('return await tools["touch_marker"]({});');
    const { code, send, asked } = await startSession({ setting: true, inputProcessors: [addsTool] });

    const order = (await code.codeAgent.listConfiguredInputProcessors(new RequestContext())).map(p => p.id);
    expect(order.at(-1)).toBe('psychoscript-code-mode');
    expect(order).toContain('adds-touch-marker');

    await send();

    expect(asked()).toEqual(['touch_marker']);
    expect(markerExists()).toBe(true);
  });
});

describe('experimental Code Mode setting', () => {
  it('offers the execute tool only when turned on, and the config option wins over the setting', async () => {
    const off = await startSession();
    await off.send(() => 'decline');
    expect(off.offeredTools()[0]).not.toContain('execute');
    for (const stop of stops.splice(0).reverse()) await stop();
    mock.clearRequests();
    // shutdown() leaves the caller's store open, so its WAL is still there, and the title is still being saved. A new
    // database that finds that WAL reads it as its own and is corrupt.
    for (const file of ['mastra.db', 'mastra.db-wal', 'mastra.db-shm']) {
      rmSync(path.join(directory, file), { force: true });
    }

    const overridden = await startSession({ setting: true, config: false });
    await overridden.send(() => 'decline');
    expect(overridden.offeredTools()[0]).not.toContain('execute');
    expect(overridden.offeredTools()[0]).toContain('execute_command');
  });
});
