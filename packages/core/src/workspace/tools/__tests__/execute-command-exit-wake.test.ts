/**
 * A command the agent stopped waiting on (started with `background: true`, or a
 * foreground command that ran past `foregroundDetachMs`) notifies the agent that
 * started it when it exits, waking its idle thread with the result.
 *
 * Real pieces throughout: LocalSandbox runs real shell processes, and the
 * notification goes through a real Agent registered on Mastra with in-memory
 * notification storage. Only the model is mocked.
 */
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createTextStreamModel, readNextRunWithParts, withTimeout } from '../../../agent/__tests__/signals-test-utils';
import { Agent } from '../../../agent/agent';
import { agentThreadStreamRuntime } from '../../../agent/thread-stream-runtime';
import { Mastra } from '../../../mastra';
import { MockMemory } from '../../../memory/mock';
import { InMemoryNotificationsStorage } from '../../../notifications/storage';
import { MastraCompositeStore } from '../../../storage/base';
import { WORKSPACE_TOOLS } from '../../constants';
import { SANDBOX_ASLEEP, SandboxError } from '../../sandbox/errors';
import { LocalSandbox } from '../../sandbox/local-sandbox';
import { Workspace } from '../../workspace';
import { executeCommandWithBackgroundTool } from '../execute-command';
import { getProcessOutputTool } from '../get-process-output';
import { createWorkspaceTools } from '../tools';
import type { ExecuteCommandToolConfig } from '../types';

const thread = { resourceId: 'user-1', threadId: 'thread-1' };

async function setup(
  config: ExecuteCommandToolConfig = {},
  {
    threadAtTopLevel = false,
    abortSignal,
    memory,
  }: { threadAtTopLevel?: boolean; abortSignal?: AbortSignal; memory?: MockMemory } = {},
) {
  const notifications = new InMemoryNotificationsStorage();
  const model = createTextStreamModel('saw it');
  const agent = new Agent({
    id: 'builder',
    name: 'Builder',
    instructions: 'Test',
    model,
    ...(memory ? { memory } : {}),
  });
  const mastra = new Mastra({
    agents: { builder: agent },
    storage: new MastraCompositeStore({ id: 'store', domains: { notifications } }),
    logger: false,
  });
  const sandbox = new LocalSandbox({ workingDirectory: process.cwd(), isolation: 'none' });
  // Notifications are opt-in; tests that check they stay off pass `notifyOnExit: false`.
  const toolConfig = { ...config, backgroundProcesses: { notifyOnExit: true, ...config.backgroundProcesses } };
  const workspace = new Workspace({ sandbox, tools: { [WORKSPACE_TOOLS.SANDBOX.EXECUTE_COMMAND]: toolConfig } });
  await workspace.init();

  const subscription = await agent.subscribeToThread(thread);
  const runs = subscription.stream[Symbol.asyncIterator]();
  const context = {
    workspace,
    mastra,
    // Direct `execute()` callers may pass the thread and resource at the top level.
    ...(threadAtTopLevel ? thread : {}),
    agent: { agentId: 'builder', toolCallId: 'call-1', ...(threadAtTopLevel ? {} : thread) },
    abortSignal,
  } as any;
  const run = (input: Record<string, unknown>) => executeCommandWithBackgroundTool.execute!(input as any, context);
  const read = (input: Record<string, unknown>) =>
    getProcessOutputTool.execute!(input as any, context) as Promise<string>;

  // A process started after the one under test whose exit does notify. Its wake
  // arriving first, and alone, proves the earlier exit was observed and sent nothing.
  const sentinelWorkspace = new Workspace({
    sandbox,
    tools: { [WORKSPACE_TOOLS.SANDBOX.EXECUTE_COMMAND]: { backgroundProcesses: { notifyOnExit: true } } },
  });
  const expectOnlySentinelWake = async () => {
    await executeCommandWithBackgroundTool.execute!({ command: 'echo sentinel', background: true } as any, {
      ...context,
      workspace: sentinelWorkspace,
    });
    const signal = await nextWake(runs);
    expect(signal.contents).toContain('sentinel');
    await expect(notifications.listNotifications({ threadId: thread.threadId })).resolves.toHaveLength(1);
  };

  return { model, context, notifications, workspace, subscription, runs, run, read, expectOnlySentinelWake };
}

/** The PID in an execute_command result, and the process behind it. */
async function processOf(workspace: Workspace, started: unknown) {
  const pid = String(started).match(/PID: (\d+)/)![1]!;
  return { pid, handle: (await workspace.sandbox!.processes!.get(pid))! };
}

/** An `onExit` callback that settles when the exit is observed, before any notification is sent. */
function observedExit() {
  let resolve!: () => void;
  const done = new Promise<void>(r => (resolve = r));
  return { onExit: () => resolve(), done };
}

/** The notification signal that woke the next run. */
async function nextWake(runs: AsyncIterator<any>, timeoutMs = 5_000) {
  const next = await withTimeout(readNextRunWithParts(runs), 'no run was woken', timeoutMs);
  if (next.done) throw new Error('thread stream ended');
  return next.value.parts.find((part: any) => part.type === 'data-signal')?.data;
}

describe('execute_command: telling the agent when a process it stopped waiting on exits', () => {
  let cleanup: Array<() => Promise<void> | void> = [];
  beforeEach(() => agentThreadStreamRuntime.resetForTests());
  afterEach(async () => {
    for (const fn of cleanup.reverse()) await fn();
    cleanup = [];
  });

  it('wakes the idle thread with the exit code and output of a background process', async () => {
    const { run, runs, subscription, workspace } = await setup();
    cleanup.push(
      () => subscription.unsubscribe(),
      () => workspace.destroy(),
    );

    const started = await run({ command: 'sleep 0.3; echo built 42 files; exit 3', background: true });
    expect(started).toMatch(/^Started background process \(PID: \d+\)\. You'll be notified when it exits$/);

    const signal = await nextWake(runs);
    expect(signal).toMatchObject({ type: 'notification', attributes: { source: 'workspace', kind: 'process-exit' } });
    expect(signal.contents).toContain('exited with code 3');
    expect(signal.contents).toContain('built 42 files');
  });

  it('moves a foreground command that runs too long to the background, then wakes the thread when it exits', async () => {
    const { run, runs, subscription, workspace } = await setup({ foregroundDetachMs: 300 });
    cleanup.push(
      () => subscription.unsubscribe(),
      () => workspace.destroy(),
    );

    const startedAt = Date.now();
    const returned = (await run({ command: 'echo compiling; sleep 1; echo done compiling' })) as string;
    expect(Date.now() - startedAt).toBeLessThan(900);
    expect(returned).toContain('compiling');
    expect(returned).not.toContain('done compiling');
    const pid = returned.match(/moved to the background \(PID: (\d+)\)/)?.[1];
    expect(pid).toBeDefined();
    expect(returned).toContain("You'll be notified when it exits.");

    // Still running, and readable like any background process.
    const handle = await workspace.sandbox!.processes!.get(pid!);
    expect(handle?.exitCode).toBeUndefined();

    const signal = await nextWake(runs);
    expect(signal.contents).toContain(`Background process ${pid}`);
    expect(signal.contents).toContain('exited with code 0');
    expect(signal.contents).toContain('done compiling');
  });

  it('returns a foreground command that finishes in time as usual, without a notification', async () => {
    const { run, expectOnlySentinelWake, subscription, workspace } = await setup({ foregroundDetachMs: 2_000 });
    cleanup.push(
      () => subscription.unsubscribe(),
      () => workspace.destroy(),
    );

    await expect(run({ command: 'echo quick' })).resolves.toBe('quick\n');
    await expectOnlySentinelWake();
  });

  it("doesn't notify about a process the agent killed", async () => {
    const { run, expectOnlySentinelWake, subscription, workspace } = await setup();
    cleanup.push(
      () => subscription.unsubscribe(),
      () => workspace.destroy(),
    );

    const started = (await run({ command: 'sleep 30', background: true })) as string;
    const pid = started.match(/PID: (\d+)/)![1]!;
    await workspace.sandbox!.processes!.kill(pid);

    await expectOnlySentinelWake();
  });

  it("doesn't notify unless the host turns notifyOnExit on", async () => {
    const exit = observedExit();
    const { run, expectOnlySentinelWake, subscription, workspace } = await setup({
      backgroundProcesses: { notifyOnExit: undefined, onExit: exit.onExit },
    });
    cleanup.push(
      () => subscription.unsubscribe(),
      () => workspace.destroy(),
    );

    await run({ command: 'echo hi', background: true });
    await exit.done;
    await expectOnlySentinelWake();
  });

  it('stays quiet when notifyOnExit is off', async () => {
    const exit = observedExit();
    const { run, expectOnlySentinelWake, subscription, workspace } = await setup({
      backgroundProcesses: { notifyOnExit: false, onExit: exit.onExit },
    });
    cleanup.push(
      () => subscription.unsubscribe(),
      () => workspace.destroy(),
    );

    await expect(run({ command: 'echo hi', background: true })).resolves.toMatch(
      /^Started background process \(PID: \d+\)$/,
    );
    await exit.done;
    await expectOnlySentinelWake();
  });

  it('stops waiting in get_process_output when waitSeconds runs out, then wakes the thread when the process exits', async () => {
    const { run, read, runs, subscription, workspace } = await setup();
    cleanup.push(
      () => subscription.unsubscribe(),
      () => workspace.destroy(),
    );

    const started = (await run({ command: 'echo working; sleep 2; echo all done', background: true })) as string;
    const pid = started.match(/PID: (\d+)/)![1]!;

    const startedAt = Date.now();
    const output = await read({ pid, waitSeconds: 1 });
    expect(Date.now() - startedAt).toBeLessThan(1_800);
    expect(output).toBe(
      "working\n\n\nStill running after waiting 1s. You'll be notified when it exits. Call get_process_output again to keep waiting, or kill_process to stop it.",
    );

    const signal = await nextWake(runs);
    expect(signal.contents).toContain('exited with code 0');
    expect(signal.contents).toContain('all done');
  });

  it('tells the agent once when the sandbox sleeps under a background process, then about its exit after a wake', async () => {
    const { run, read, runs, subscription, workspace } = await setup();
    cleanup.push(
      () => subscription.unsubscribe(),
      () => workspace.destroy(),
    );
    // LocalSandbox can't sleep: the first wait on the process fails the way a sleeping
    // Platform sandbox's does, and the next wait (the agent waking it) settles `woken`.
    const processes = workspace.sandbox!.processes!;
    const spawn = processes.spawn.bind(processes);
    let sleep!: () => void;
    let calls = 0;
    processes.spawn = async (command, options) => {
      const handle = await spawn(command, options);
      const realWait = handle.wait.bind(handle);
      let wake: (() => void) | undefined;
      handle.wait = (opts?: Parameters<typeof handle.wait>[0]) => {
        if (calls++ === 0) {
          return new Promise((_, reject) => {
            sleep = () =>
              reject(
                Object.assign(new SandboxError('asleep', SANDBOX_ASLEEP), {
                  woken: new Promise<void>(resolve => (wake = resolve)),
                }),
              );
          });
        }
        wake?.();
        return realWait(opts);
      };
      return handle;
    };

    const started = (await run({ command: 'sleep 2; echo all done', background: true })) as string;
    const pid = started.match(/PID: (\d+)/)![1]!;

    sleep();
    const asleep = await nextWake(runs);
    expect(asleep).toMatchObject({ attributes: { source: 'workspace', kind: 'sandbox-asleep' } });
    expect(asleep.contents).toContain(`background process ${pid}`);
    expect(asleep.contents).toContain("It's paused, not ended.");
    // Waiting again would wake the sandbox: that's left to the agent.
    await new Promise(resolve => setTimeout(resolve, 100));
    expect(calls).toBe(1);

    // A short read wakes the sandbox but returns before the exit, so the exit is still news.
    expect(await read({ pid, waitSeconds: 1 })).toContain('Still running');
    const exited = await nextWake(runs);
    expect(exited).toMatchObject({ attributes: { kind: 'process-exit' } });
    expect(exited.contents).toContain('exited with code 0');
  });

  it('says the sandbox slept when it goes to sleep during a get_process_output wait', async () => {
    const { run, read, subscription, workspace } = await setup({ backgroundProcesses: { notifyOnExit: false } });
    cleanup.push(
      () => subscription.unsubscribe(),
      () => workspace.destroy(),
    );
    const started = (await run({ command: 'sleep 5', background: true })) as string;
    const pid = started.match(/PID: (\d+)/)![1]!;
    const handle = (await workspace.sandbox!.processes!.get(pid))!;
    handle.wait = () => Promise.reject(new SandboxError('asleep', SANDBOX_ASLEEP));

    expect(await read({ pid, waitSeconds: 5 })).toBe(
      "(no output yet)\n\nThe sandbox went to sleep with this process in it. It's paused, not ended. Call get_process_output again with waitSeconds to wake the sandbox and keep waiting.",
    );
  });
  it("doesn't notify about an exit get_process_output already returned", async () => {
    const { run, read, expectOnlySentinelWake, subscription, workspace } = await setup();
    const dir = await mkdtemp(join(tmpdir(), 'exit-seen-'));
    cleanup.push(
      () => subscription.unsubscribe(),
      () => workspace.destroy(),
      () => rm(dir, { recursive: true, force: true }),
    );

    // The process can't exit until the test lets it, so the read is already waiting.
    const go = join(dir, 'go');
    const started = (await run({
      command: `while [ ! -f ${go} ]; do sleep 0.05; done; echo all done`,
      background: true,
    })) as string;
    const { pid, handle } = await processOf(workspace, started);
    const wait = vi.spyOn(handle, 'wait');
    const reading = read({ pid, waitSeconds: 5 });
    await vi.waitFor(() => expect(wait).toHaveBeenCalled());
    await writeFile(go, '');
    expect(await reading).toContain('Exit code: 0');

    await expectOnlySentinelWake();
  });

  it('records a process the cancelled run stopped for the next turn, without waking the thread', async () => {
    const cancel = new AbortController();
    const memory = new MockMemory();
    await memory.createThread(thread);
    const { model, context, run, notifications, subscription, workspace } = await setup(
      {},
      { abortSignal: cancel.signal, memory },
    );
    cleanup.push(
      () => subscription.unsubscribe(),
      () => workspace.destroy(),
    );

    const started = await run({ command: 'echo serving; sleep 30', background: true });
    const { handle } = await processOf(workspace, started);
    await vi.waitFor(() => expect(handle.stdout).toContain('serving'));
    cancel.abort();

    await vi.waitFor(async () => {
      const [record] = await notifications.listNotifications({ threadId: thread.threadId });
      expect(record?.summary).toContain('was stopped when the run was cancelled');
      expect(record?.summary).toContain('serving');
    });
    // Saved to the thread for the agent's next turn, without a model call.
    await vi.waitFor(async () => {
      const { messages } = await memory.recall(thread);
      expect(JSON.stringify(messages)).toContain('was stopped when the run was cancelled');
    });
    expect(model.doStreamCalls).toHaveLength(0);

    // A process from the next run exits normally and wakes the thread, so the count
    // above could have moved, and that call's prompt carries the cancelled notice.
    context.abortSignal = undefined;
    await run({ command: 'echo sentinel', background: true });
    await vi.waitFor(() => expect(model.doStreamCalls).toHaveLength(1));
    const prompt = JSON.stringify(model.doStreamCalls[0]!.prompt);
    expect(prompt).toContain('was stopped when the run was cancelled');
    expect(prompt).toContain('sentinel');
  });

  it('records a process stopped by cancelling the run while get_process_output waits on it', async () => {
    const cancel = new AbortController();
    const memory = new MockMemory();
    await memory.createThread(thread);
    // The process outlives the run that started it, so only the waiting read can stop it.
    const { model, run, read, notifications, subscription, workspace } = await setup(
      { backgroundProcesses: { abortSignal: null } },
      { abortSignal: cancel.signal, memory },
    );
    cleanup.push(
      () => subscription.unsubscribe(),
      () => workspace.destroy(),
    );

    const started = await run({ command: 'sleep 30', background: true });
    const { pid, handle } = await processOf(workspace, started);
    const wait = vi.spyOn(handle, 'wait');
    const reading = read({ pid, waitSeconds: 20 });
    await vi.waitFor(() => expect(wait).toHaveBeenCalled());
    cancel.abort();
    await reading;

    await vi.waitFor(async () => {
      const [record] = await notifications.listNotifications({ threadId: thread.threadId });
      expect(record?.summary).toContain('was stopped when the run was cancelled');
    });
    await vi.waitFor(async () => {
      const { messages } = await memory.recall(thread);
      expect(JSON.stringify(messages)).toContain('was stopped when the run was cancelled');
    });
    expect(model.doStreamCalls).toHaveLength(0);
  });

  it.each([
    ['started in the background', {}, { background: true }],
    ['moved to the background', { foregroundDetachMs: 100 }, {}],
  ])("keeps the browser's CDP URL out of the notification for a command %s", async (_name, config, input) => {
    const { context, run, notifications, runs, subscription, workspace } = await setup(config);
    cleanup.push(
      () => subscription.unsubscribe(),
      () => workspace.destroy(),
    );
    const browser = {
      id: 'cdp-notification-test',
      isBrowserRunning: () => true,
      getCdpUrl: () => 'ws://localhost:9222/devtools?token=secret-token',
      onBrowserClosed: () => () => {},
    };
    context.workspace = new Proxy(workspace, {
      get: (target, key) => {
        if (key === 'browser') return browser;
        const value = Reflect.get(target, key, target);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
    const spawn = vi.spyOn(workspace.sandbox!.processes!, 'spawn');

    const command = 'sleep 0.5; agent-browser open https://example.com';
    await run({ command, ...input });
    expect(spawn.mock.calls.at(-1)![0]).toContain('secret-token');

    const signal = await nextWake(runs);
    expect(signal.contents).toContain(command);
    const stored = await notifications.listNotifications({ threadId: thread.threadId });
    expect(stored).toHaveLength(1);
    expect(stored[0]!.payload).toMatchObject({ command });
    expect(stored[0]!.summary.split('Last output:')[0]).not.toContain('secret-token');
  });

  it('notifies about a process that hit its timeout', async () => {
    const { run, runs, subscription, workspace } = await setup();
    cleanup.push(
      () => subscription.unsubscribe(),
      () => workspace.destroy(),
    );

    await run({ command: 'echo started; sleep 30', background: true, timeout: 0.3 });

    const signal = await nextWake(runs);
    expect(signal.contents).toContain('timed out');
    expect(signal.contents).toContain('started');
  });

  it('notifies when the thread and resource are passed at the top level of a direct call', async () => {
    const { run, runs, subscription, workspace } = await setup({}, { threadAtTopLevel: true });
    cleanup.push(
      () => subscription.unsubscribe(),
      () => workspace.destroy(),
    );

    const started = await run({ command: 'echo direct', background: true });
    expect(started).toContain("You'll be notified when it exits");

    const signal = await nextWake(runs);
    expect(signal.contents).toContain('direct');
  });
});

describe('execute_command: the tool description promises only what the config turns on', () => {
  const describeTool = async (config: ExecuteCommandToolConfig) => {
    const sandbox = new LocalSandbox({ workingDirectory: process.cwd(), isolation: 'none' });
    const workspace = new Workspace({ sandbox, tools: { [WORKSPACE_TOOLS.SANDBOX.EXECUTE_COMMAND]: config } });
    const tools = await createWorkspaceTools(workspace);
    const tool = tools[WORKSPACE_TOOLS.SANDBOX.EXECUTE_COMMAND] as any;
    const background = tool.inputSchema.shape.background.description as string;
    return { description: tool.description as string, background };
  };

  it('promises neither notifications nor detaching by default', async () => {
    const { description, background } = await describeTool({});
    expect(description).not.toMatch(/notif/i);
    expect(description).not.toContain('moves to the background');
    expect(background).not.toMatch(/notif/i);
  });

  it('describes notifications and the configured detach time when they are on', async () => {
    const { description, background } = await describeTool({
      foregroundDetachMs: 45_000,
      backgroundProcesses: { notifyOnExit: true },
    });
    expect(description).toContain('a notification with its exit code');
    expect(description).toContain('still running after 45 seconds moves to the background');
    expect(background).toContain('When the result says so, you are notified when it exits');
  });
});
