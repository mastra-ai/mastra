/**
 * A wake run (an idle thread woken by a notification or signal) must send the
 * model the same tools and system text as a normal turn on that thread. Any
 * difference rewrites the cached prompt prefix twice: once for the wake, and
 * again for the next normal turn.
 *
 * These wakes go through Mastra Code's notification delivery policy
 * (`deliveryPolicy.decide` → `getWakeStreamOptions` in `index.ts`), whose
 * stream options core spreads into the run. That is the path a running Mastra
 * Code process takes for its own threads. A thread claimed by a live owner
 * through a peer advertisement takes the owner's `buildStreamOptions` instead,
 * which already matches a turn.
 */
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { CONTROLLER_RUN_BINDING_KEY } from '@mastra/core/agent-controller';
import type { AgentController, ControllerRunBinding, Session } from '@mastra/core/agent-controller';
import type { RequestContext } from '@mastra/core/request-context';
import { InMemoryStore } from '@mastra/core/storage';
import { LocalFilesystem, Workspace } from '@mastra/core/workspace';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { setCustomProvidersSource } from '../agents/custom-provider-source.js';
import { createMastraCodeAgentController } from '../index.js';
import { cleanupResolvableDirs, makeResolvableDir } from '../plugins/__tests__/resolvable-dir.js';
import { PluginManager } from '../plugins/manager.js';

vi.setConfig({ testTimeout: 60_000 });

const directories: string[] = [];
const stops: Array<() => Promise<unknown> | unknown> = [];
afterEach(async () => {
  setCustomProvidersSource(undefined);
  vi.unstubAllEnvs();
  cleanupResolvableDirs();
  for (const stop of stops.splice(0).reverse()) await stop();
  await Promise.all(directories.splice(0).map(path => rm(path, { recursive: true, force: true })));
});

type ChatRequest = {
  tools?: Array<{ function: { name: string } }>;
  messages: Array<{ role: string; content: unknown }>;
};

/** A tool the model calls in reply to a request, or undefined for a text reply. */
type Answer = (request: ChatRequest) => { toolName: string } | undefined;

/** Answers every model call with a short text reply (or the tool call `answer` picks) and records the request. */
async function startModelServer(answer?: Answer) {
  const requests: ChatRequest[] = [];
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', chunk => (body += chunk));
    req.on('end', () => {
      requests.push(JSON.parse(body) as ChatRequest);
      const chunk = (delta: object, finish: string | null = null) =>
        `data: ${JSON.stringify({ id: 'c', object: 'chat.completion.chunk', created: 0, model: 'model', choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      const call = answer?.(requests.at(-1)!);
      if (call) {
        const toolCall = {
          index: 0,
          id: `call-${requests.length}`,
          type: 'function',
          function: { name: call.toolName, arguments: '{}' },
        };
        res.end(chunk({ role: 'assistant', tool_calls: [toolCall] }) + chunk({}, 'tool_calls') + 'data: [DONE]\n\n');
        return;
      }
      res.end(chunk({ role: 'assistant', content: 'ok' }) + chunk({}, 'stop') + 'data: [DONE]\n\n');
    });
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  stops.push(() => new Promise(resolve => server.close(resolve)));
  const { port } = server.address() as AddressInfo;
  setCustomProvidersSource(() => [
    { name: 'Fixture LLM', url: `http://127.0.0.1:${port}/v1`, apiKey: 'sk-fixture', models: ['model'] },
  ]);
  return requests;
}

async function start(modeId: string, options: { answer?: Answer; pluginManager?: PluginManager } = {}) {
  vi.stubEnv('MASTRACODE_DISABLE_OBSERVATIONAL_MEMORY', '1');
  vi.stubEnv('MASTRACODE_DISABLE_UNIX_SOCKET_PUBSUB', '1');
  const directory = await mkdtemp(join(tmpdir(), 'wake-run-matches-turn-'));
  directories.push(directory);
  vi.stubEnv('MASTRA_APP_DATA_DIR', join(directory, 'app-data'));
  const requests = await startModelServer(options.answer);
  const result = await createMastraCodeAgentController({
    cwd: directory,
    homeDir: directory,
    settingsPath: join(directory, 'settings.json'),
    storage: new InMemoryStore(),
    storageBackend: 'libsql',
    workspace: new Workspace({ filesystem: new LocalFilesystem({ basePath: directory }) }),
    intervalHandlers: [],
    disableMcp: true,
    disableHooks: true,
    disablePlugins: !options.pluginManager,
    ...(options.pluginManager && { pluginManager: options.pluginManager }),
    disableGithubSignals: true,
  });
  const controller = result.controller as AgentController<any>;
  stops.push(() => result.stopNotificationDispatch?.());
  stops.push(() => controller.getMastra()?.shutdown?.());
  await controller.init();
  const session = (await controller.createSession({ id: 'wake-session', ownerId: 'test' })) as Session<any>;
  await session.thread.create();
  await session.mode.switch({ modeId });
  await session.model.switch('fixture-llm/model');
  const errors: string[] = [];
  session.subscribe(event => {
    if (event.type === 'error') errors.push(event.error.message);
  });
  const agent = controller.getMastra()!.getAgentById('code-agent');
  return { controller, session, agent, requests, errors };
}

const toolNames = (request: ChatRequest) => (request.tools ?? []).map(tool => tool.function.name);
const systemText = (request: ChatRequest) =>
  request.messages.filter(message => message.role === 'system').map(message => message.content);
// Other model calls (a thread title, say) can land between the turn and the
// wake, so each request is found by the user message that ends it.
const endingWith = (requests: ChatRequest[], matches: (content: string) => boolean) =>
  requests.find(request => {
    const last = request.messages.at(-1);
    return last?.role === 'user' && typeof last.content === 'string' && matches(last.content);
  });

describe.each(['build', 'plan'])('a wake run in %s mode', modeId => {
  it('sends the same tools, in the same order, and the same system text as a normal turn', async () => {
    const { controller, session, agent, requests, errors } = await start(modeId);
    // Every run starts with its own request context, which holds the binding a
    // step on another process rebuilds the run's call-time tools from.
    const bindings: ControllerRunBinding[] = [];
    const stream = agent.stream.bind(agent);
    vi.spyOn(agent, 'stream').mockImplementation((messages, options) => {
      const binding = (options?.requestContext as RequestContext | undefined)?.getRaw(CONTROLLER_RUN_BINDING_KEY);
      if (binding) bindings.push({ ...(binding as ControllerRunBinding) });
      return stream(messages, options);
    });

    await session.sendMessage({ content: 'Hello.' });
    await vi.waitFor(() => expect(session.run.isRunning()).toBe(false), { timeout: 10_000 });
    const turn = endingWith(requests, content => content === 'Hello.');
    expect(turn).toBeDefined();
    const turnBinding = bindings.at(-1);
    expect(turnBinding).toBeDefined();
    const bindingsBeforeWake = bindings.length;

    const sent = await agent.sendNotificationSignal(
      { source: 'inbox', kind: 'task', priority: 'high', summary: 'Wake up.' },
      { resourceId: session.identity.getResourceId(), threadId: session.thread.getId()! },
    );
    expect(sent.decision).toMatchObject({ action: 'deliver' });
    const isWake = (content: string) => content.startsWith('<notification');
    await vi.waitFor(() => expect(endingWith(requests, isWake)).toBeDefined(), { timeout: 10_000 });
    await vi.waitFor(() => expect(session.run.isRunning()).toBe(false), { timeout: 10_000 });
    const wake = endingWith(requests, isWake)!;

    // A normal turn carries the controller tools and the mode's own instructions.
    expect(toolNames(turn!)).toContain('ask_user');
    const modeInstructions = controller.listModes().find(mode => mode.id === modeId)!.instructions!;
    expect(systemText(turn!).join('\n')).toContain(modeInstructions);
    expect(toolNames(wake)).toEqual(toolNames(turn!));
    expect(systemText(wake)).toEqual(systemText(turn!));
    // The wake binds the run to the same controller, agent, session, thread, and
    // mode as the turn, which is what another process checks before rebuilding it.
    // Pins and the run's own id are fixed per run.
    const wakeBinding = bindings.slice(bindingsBeforeWake).at(0);
    expect(wakeBinding).toBeDefined();
    const identity = ({
      controllerId,
      agentId,
      sessionId,
      ownerId,
      resourceId,
      threadId,
      modeId,
    }: ControllerRunBinding) => ({
      controllerId,
      agentId,
      sessionId,
      ownerId,
      resourceId,
      threadId,
      modeId,
    });
    expect(identity(wakeBinding!)).toEqual(identity(turnBinding!));
    expect(wakeBinding!.modelId).toBe('fixture-llm/model');
    expect(errors).toEqual([]);
  });
});

describe('a wake run on a thread saved in another mode', () => {
  it("uses the thread's saved mode, not the session's current mode", async () => {
    const { controller, session, agent, requests, errors } = await start('plan');

    await session.sendMessage({ content: 'Hello.' });
    await vi.waitFor(() => expect(session.run.isRunning()).toBe(false), { timeout: 10_000 });
    const planTurn = endingWith(requests, content => content === 'Hello.');
    expect(planTurn).toBeDefined();

    // The session moves to build mode, but the thread keeps plan as its saved mode.
    await session.mode.switch({ modeId: 'build' });
    const threadId = session.thread.getId()!;
    await session.thread.setSettingOn({ threadId, key: 'currentModeId', value: 'plan' });
    expect(session.mode.get()).toBe('build');

    const sent = await agent.sendNotificationSignal(
      { source: 'inbox', kind: 'task', priority: 'high', summary: 'Wake up.' },
      { resourceId: session.identity.getResourceId(), threadId },
    );
    expect(sent.decision).toMatchObject({ action: 'deliver' });
    const isWake = (content: string) => content.startsWith('<notification');
    await vi.waitFor(() => expect(endingWith(requests, isWake)).toBeDefined(), { timeout: 10_000 });
    await vi.waitFor(() => expect(session.run.isRunning()).toBe(false), { timeout: 10_000 });
    const wake = endingWith(requests, isWake)!;

    const modes = controller.listModes();
    const buildInstructions = modes.find(mode => mode.id === 'build')!.instructions!;
    const planInstructions = modes.find(mode => mode.id === 'plan')!.instructions!;
    expect(systemText(wake).join('\n')).toContain(planInstructions);
    expect(systemText(wake).join('\n')).not.toContain(buildInstructions);
    expect(toolNames(wake)).toEqual(toolNames(planTurn!));
    expect(systemText(wake)).toEqual(systemText(planTurn!));
    expect(errors).toEqual([]);
  });
});

describe('a wake run that calls a plugin tool', () => {
  it('runs the tool, as a normal turn does', async () => {
    // A plugin that builds its tools from the plugin context with createTool, as the Director plugin does.
    const pluginDir = makeResolvableDir('wake-plugin');
    const ran = join(pluginDir, 'ran');
    mkdirSync(join(pluginDir, 'src'), { recursive: true });
    writeFileSync(
      join(pluginDir, 'src/index.ts'),
      `import { writeFileSync } from 'node:fs';
import { createTool } from '@mastra/core/tools';
import { z } from 'zod';
export default {
  id: 'acme.wake',
  tools: context => ({
    wake_probe: {
      tool: createTool({
        id: 'wake_probe',
        description: 'Records that it ran.',
        inputSchema: z.object({}),
        execute: async () => {
          writeFileSync(${JSON.stringify(ran)}, context.getController?.() ? 'controller' : 'none');
          return { ok: true };
        },
      }),
    },
  }),
};`,
    );
    const directory = await mkdtemp(join(tmpdir(), 'wake-plugin-project-'));
    directories.push(directory);
    const pluginManager = new PluginManager({ projectRoot: directory, homeDir: directory });
    await pluginManager.installLocal(pluginDir, 'project');

    const isWake = (content: string) => content.startsWith('<notification');
    const answer: Answer = request => {
      const last = request.messages.at(-1);
      return last?.role === 'user' && typeof last.content === 'string' && isWake(last.content)
        ? { toolName: 'wake_probe' }
        : undefined;
    };
    const { session, agent, requests, errors } = await start('build', { answer, pluginManager });

    await session.sendMessage({ content: 'Hello.' });
    await vi.waitFor(() => expect(session.run.isRunning()).toBe(false), { timeout: 10_000 });
    const turn = endingWith(requests, content => content === 'Hello.');
    expect(toolNames(turn!)).toContain('wake_probe');

    const sent = await agent.sendNotificationSignal(
      { source: 'inbox', kind: 'task', priority: 'high', summary: 'Wake up.' },
      { resourceId: session.identity.getResourceId(), threadId: session.thread.getId()! },
    );
    expect(sent.decision).toMatchObject({ action: 'deliver' });
    await vi.waitFor(() => expect(endingWith(requests, isWake)).toBeDefined(), { timeout: 10_000 });
    // The tool result goes back to the model in the request after the wake. A thread-title request
    // can land after it, so it is found by its last message, not by position.
    const toolResult = () => requests.find(request => request.messages.at(-1)?.role === 'tool');
    await vi.waitFor(() => expect(toolResult()).toBeDefined(), { timeout: 10_000 });
    await vi.waitFor(() => expect(session.run.isRunning()).toBe(false), { timeout: 10_000 });

    const wake = endingWith(requests, isWake)!;
    expect(toolNames(wake)).toEqual(toolNames(turn!));
    const result = JSON.stringify(toolResult()!.messages.at(-1)!.content);
    expect(result.includes('not found'), `the woken run could not find the plugin tool: ${result.slice(0, 300)}`).toBe(
      false,
    );
    expect(existsSync(ran), 'the plugin tool did not run on the woken run').toBe(true);
    expect(errors).toEqual([]);
  });
});
