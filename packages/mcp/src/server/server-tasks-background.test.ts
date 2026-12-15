import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { MockLanguageModelV2 } from '@internal/ai-sdk-v5/test';
import { Agent } from '@mastra/core/agent';
import { FGADeniedError, MastraFGAPermissions } from '@mastra/core/auth/ee';
import type { BackgroundTask, BackgroundTaskManagerConfig } from '@mastra/core/background-tasks';
import { Mastra } from '@mastra/core/mastra';
import type { SpanRecord } from '@mastra/core/storage';
import { createTool } from '@mastra/core/tools';
import { createStep, createWorkflow } from '@mastra/core/workflows';
import { LibSQLStore } from '@mastra/libsql';
import { DefaultExporter, Observability } from '@mastra/observability';
import type { Client } from '@modelcontextprotocol/client';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod/v4';
import { TaskRequester } from '../client/tasks/requester';
import { taskKeyOf, tasksCapabilityEntry } from '../shared/tasks';
import type { MCPDetailedTask } from '../shared/tasks';
import { authFor, makeCrashy, makeNightly, runsIn, stepsIn } from './__tests__/background-tasks.mock';
import { connectClient, rawRequest, serveHTTP } from './__tests__/harness.mock';
import { MCPServer } from './server';
import type { MCPServerConfig } from './server';
import { TASK_EXPIRED_MESSAGE, TASK_LOST_MESSAGE } from './tasks/background-store';
import { InMemoryMCPTaskStore } from './tasks/in-memory-store';

vi.setConfig({ testTimeout: 60_000 });

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
// Below the manager's 3s minimum lease: MASTRA_BACKGROUND_TASKS_MIN_LEASE_MS (internal, test-only) lowers
// the floor for this file and for the child servers it spawns, which inherit the env.
const LEASE_MS = 600;
beforeAll(() => {
  vi.stubEnv('MASTRA_BACKGROUND_TASKS_MIN_LEASE_MS', String(LEASE_MS));
});
afterAll(() => {
  vi.unstubAllEnvs();
});
const here = fileURLToPath(new URL('.', import.meta.url));

class User {
  constructor(readonly id: string) {}
}

interface Probe {
  runs: Array<{ tool: string; resumeData: unknown }>;
  /** When set, `waits` stays open until it settles, so a test controls when its tasks finish. */
  hold?: Promise<void>;
}

/** A release: `prepare` (a side effect), then `ask` who approves. Records every step start in `probe`. */
function makeApproval(probe: Probe) {
  return createWorkflow({
    id: 'approval',
    description: 'Prepares a release, then asks who approves it',
    inputSchema: z.object({ release: z.string() }),
    outputSchema: z.object({ outcome: z.string() }),
  })
    .then(
      createStep({
        id: 'prepare',
        inputSchema: z.object({ release: z.string() }),
        outputSchema: z.object({ release: z.string() }),
        execute: async ({ inputData }) => {
          probe.runs.push({ tool: 'prepare', resumeData: undefined });
          return inputData;
        },
      }),
    )
    .then(
      createStep({
        id: 'ask',
        inputSchema: z.object({ release: z.string() }),
        outputSchema: z.object({ outcome: z.string() }),
        suspendSchema: z.object({ message: z.string() }),
        resumeSchema: z.object({ approver: z.string() }),
        execute: async ({ inputData, resumeData, suspend }) => {
          probe.runs.push({ tool: 'ask', resumeData });
          if (!resumeData) return suspend({ message: `Who approves ${inputData.release}?` });
          return { outcome: `${inputData.release} approved by ${resumeData.approver}` };
        },
      }),
    )
    .commit();
}

/** Runs one step for a while, unless aborted. */
function makeSlow(probe: Probe) {
  return createWorkflow({
    id: 'slow',
    description: 'Runs one long step',
    inputSchema: z.object({}),
    outputSchema: z.object({}),
  })
    .then(
      createStep({
        id: 'long',
        inputSchema: z.object({}),
        outputSchema: z.object({}),
        execute: async ({ abortSignal }) => {
          await new Promise<void>(resolve => {
            const timer = setTimeout(resolve, LEASE_MS * 1.5);
            abortSignal.addEventListener('abort', () => (clearTimeout(timer), resolve()), { once: true });
          });
          probe.runs.push({ tool: 'long', resumeData: abortSignal.aborted ? 'aborted' : 'done' });
          return {};
        },
      }),
    )
    .commit();
}

function makeResearcher() {
  return new Agent({
    id: 'researcher',
    name: 'researcher',
    description: 'Researches a topic',
    instructions: 'Research',
    model: new MockLanguageModelV2({
      doGenerate: async () => ({
        content: [{ type: 'text', text: 'found it' }],
        finishReason: 'stop',
        usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
        warnings: [],
      }),
    }),
  });
}

function makeTools(probe: Probe, counterFile: string) {
  return {
    echo: createTool({
      id: 'echo',
      description: 'Echoes its text',
      inputSchema: z.object({ text: z.string() }),
      execute: async ({ text }) => {
        probe.runs.push({ tool: 'echo', resumeData: undefined });
        return `echo: ${text}`;
      },
    }),
    approve: createTool({
      id: 'approve',
      description: 'Asks who approves before finishing',
      inputSchema: z.object({ item: z.string() }),
      suspendSchema: z.object({ message: z.string() }),
      resumeSchema: z.object({ approver: z.string() }),
      execute: async ({ item }, context) => {
        probe.runs.push({ tool: 'approve', resumeData: context.resumeData });
        if (!context.resumeData) {
          await context.suspend?.({ message: `Who approves ${item}?` });
          return;
        }
        return `${item} approved by ${context.resumeData.approver}`;
      },
    }),
    hang: createTool({
      id: 'hang',
      description: 'Runs until aborted',
      inputSchema: z.object({}),
      execute: async (_input, context) => {
        await new Promise<void>(resolve => context.abortSignal?.addEventListener('abort', () => resolve()));
        probe.runs.push({ tool: 'hang', resumeData: 'aborted' });
        return 'stopped';
      },
    }),
    crashy: makeCrashy(counterFile),
    approveTwice: createTool({
      id: 'approveTwice',
      description: 'Asks who approves, then asks them to confirm',
      inputSchema: z.object({}),
      suspendSchema: z.object({ message: z.string() }),
      resumeSchema: z.object({ approver: z.string().optional(), confirmed: z.boolean().optional() }),
      execute: async (_input, context) => {
        probe.runs.push({ tool: 'approveTwice', resumeData: context.resumeData });
        if (context.resumeData?.confirmed) return 'confirmed';
        const message = context.resumeData?.approver ? `Confirm, ${context.resumeData.approver}?` : 'Who approves?';
        await context.suspend?.({ message });
      },
    }),
    waits: createTool({
      id: 'waits',
      description: 'Takes a while unless aborted',
      inputSchema: z.object({}),
      execute: async (_input, context) => {
        probe.runs.push({ tool: 'waits', resumeData: 'start' });
        await probe.hold;
        const aborted = await new Promise<boolean>(resolve => {
          const timer = setTimeout(() => resolve(false), LEASE_MS * 1.5);
          context.abortSignal?.addEventListener('abort', () => {
            clearTimeout(timer);
            resolve(true);
          });
        });
        probe.runs.push({ tool: 'waits', resumeData: aborted ? 'aborted' : 'finished' });
        return 'waited';
      },
    }),
    counted: createTool({
      id: 'counted',
      description: 'Takes a while, counting its runs',
      inputSchema: z.object({}),
      execute: async () => {
        probe.runs.push({ tool: 'counted', resumeData: undefined });
        await sleep(LEASE_MS * 2.5);
        return 'counted';
      },
    }),
  };
}

interface Instance {
  url: URL;
  server: MCPServer;
  mastra: Mastra;
  close(): Promise<void>;
}

describe('MCPServer tasks on Mastra background tasks (libsql)', () => {
  let dir: string;
  let db: string;
  let counterFile: string;
  let probe: Probe;
  const instances: Instance[] = [];
  const children: ChildProcess[] = [];
  const clients: Client[] = [];

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'mcp-bg-tasks-'));
    db = `file:${join(dir, 'mastra.db')}`;
    counterFile = join(dir, 'crashy-runs');
    probe = { runs: [] };
  });

  afterEach(async () => {
    for (const child of children.splice(0)) child.kill('SIGKILL');
    await Promise.all(clients.splice(0).map(client => client.close()));
    for (const instance of instances.splice(0)) await instance.close();
    rmSync(dir, { recursive: true, force: true });
  });

  async function instance(
    tasks: MCPServerConfig['tasks'],
    {
      backgroundTasks = {},
      extra = {},
      mastraExtra = {},
    }: {
      backgroundTasks?: Partial<BackgroundTaskManagerConfig>;
      extra?: Partial<MCPServerConfig>;
      mastraExtra?: Record<string, unknown>;
    } = {},
  ): Promise<Instance> {
    const server = new MCPServer({
      name: 'Tasks',
      version: '1.0.0',
      tools: makeTools(probe, counterFile),
      tasks,
      ...extra,
    });
    const mastra = new Mastra({
      logger: false,
      storage: new LibSQLStore({ id: 'tasks', url: db }),
      backgroundTasks: { enabled: true, leaseDurationMs: LEASE_MS, ...backgroundTasks },
      mcpServers: { tasks: server },
      ...mastraExtra,
    });
    const served = await serveHTTP(server, {
      auth: req => {
        const info = authFor(String(req.headers['x-test-user'] ?? 'alice'));
        const sub = req.headers['x-test-sub'];
        return typeof sub === 'string' ? { ...info, extra: { sub } } : info;
      },
    });
    let closed = false;
    const created: Instance = {
      url: served.url,
      server,
      mastra,
      close: async () => {
        if (closed) return;
        closed = true;
        await served.close();
        await mastra.shutdown();
      },
    };
    instances.push(created);
    return created;
  }

  async function call(
    url: URL,
    name: string,
    args: Record<string, unknown> = {},
    headers: Record<string, string> = {},
  ) {
    const response = await rawRequest(url, {
      method: 'tools/call',
      params: { name, arguments: args },
      capabilities: { extensions: tasksCapabilityEntry() },
      headers: { 'x-test-user': 'alice', 'mcp-name': name, ...headers },
    });
    const { result, error } = response.json();
    if (error) throw new Error(JSON.stringify(error));
    expect(result).toMatchObject({ resultType: 'task' });
    return result.taskId as string;
  }

  async function requester(url: URL, user = 'alice', headers: Record<string, string> = {}) {
    const client = await connectClient(url, {}, { 'x-test-user': user, ...headers });
    clients.push(client);
    return new TaskRequester(client);
  }

  async function waitFor(tasks: TaskRequester, taskId: string, status: MCPDetailedTask['status'], ms = 20_000) {
    const deadline = Date.now() + ms;
    let task: MCPDetailedTask | undefined;
    while (Date.now() < deadline) {
      task = await tasks.get(taskId);
      if (task.status === status) return task;
      await sleep(50);
    }
    throw new Error(`task never reached ${status}; last ${JSON.stringify(task)}`);
  }

  async function rows(mastra: Mastra) {
    return (await mastra.backgroundTaskManager!.listTasks({ agentId: 'mcp-server:tasks' })).tasks;
  }

  /** Starts the server in its own process, so it can be killed mid-task. */
  async function child(
    recover: boolean,
    slots = 'default',
    mode = 'always',
    traced = false,
    env: NodeJS.ProcessEnv = {},
  ): Promise<{ url: URL; process: ChildProcess }> {
    // One node process (no tsx wrapper process), so SIGKILL kills the server itself.
    const proc = spawn(
      process.execPath,
      [
        '--import',
        'tsx',
        join(here, '__tests__/background-tasks-child.ts'),
        db,
        counterFile,
        String(recover),
        slots,
        mode,
        traced ? 'traced' : 'untraced',
        String(LEASE_MS),
      ],
      { cwd: join(here, '../..'), stdio: ['ignore', 'pipe', 'inherit'], env: { ...process.env, ...env } },
    );
    children.push(proc);
    const url = await new Promise<URL>((resolve, reject) => {
      let out = '';
      proc.stdout!.on('data', chunk => {
        out += String(chunk);
        const ready = out.match(/READY (\S+)/);
        if (ready) resolve(new URL(ready[1]!));
      });
      proc.once('exit', code => reject(new Error(`server process exited (${code}) before it was ready`)));
    });
    return { url, process: proc };
  }

  async function until(check: () => boolean, ms = 20_000) {
    const deadline = Date.now() + ms;
    while (!check()) {
      if (Date.now() > deadline) throw new Error('condition never held');
      await sleep(50);
    }
  }

  it('serves a task created on one instance from another: read, answer, and run there', async () => {
    const a = await instance({ tools: { approve: 'always', echo: 'always' } });
    const b = await instance({ tools: { approve: 'always', echo: 'always' } });

    const echoed = await call(a.url, 'echo', { text: 'hi' });
    const onB = await requester(b.url);
    expect(await waitFor(onB, echoed, 'completed')).toMatchObject({
      result: { content: [{ type: 'text', text: 'echo: hi' }] },
    });

    const taskId = await call(a.url, 'approve', { item: 'invoice' });
    const waiting = await waitFor(onB, taskId, 'input_required');
    const [key] = Object.keys(waiting.inputRequests ?? {});
    await onB.update(taskId, { [key!]: { action: 'accept', content: { approver: 'bob' } } });
    const done = await waitFor(await requester(a.url), taskId, 'completed');
    expect(done).toMatchObject({ result: { content: [{ type: 'text', text: 'invoice approved by bob' }] } });
    // One run per attempt: the first, and one resume.
    expect(probe.runs.filter(run => run.tool === 'approve')).toEqual([
      { tool: 'approve', resumeData: undefined },
      { tool: 'approve', resumeData: { approver: 'bob' } },
    ]);
  });

  it('ignores an answer to a question the task already moved past', async () => {
    const tools = { tools: { approveTwice: 'always' as const } };
    const a = await instance(tools);
    const b = await instance(tools);
    const onA = await requester(a.url);
    const onB = await requester(b.url);
    const taskId = await call(a.url, 'approveTwice');
    const [k1] = Object.keys((await waitFor(onA, taskId, 'input_required')).inputRequests ?? {});

    // B reads the task waiting on K1, then stalls before writing its answer.
    const storageB = await b.mastra.backgroundTaskManager!.getStorage();
    const write = storageB.updateTask.bind(storageB);
    let reachedWrite!: () => void;
    const stalled = new Promise<void>(resolve => (reachedWrite = resolve));
    let release!: () => void;
    const released = new Promise<void>(resolve => (release = resolve));
    vi.spyOn(storageB, 'updateTask').mockImplementation(async (...args) => {
      const responses = (args[1].metadata as { inputResponses?: Record<string, unknown> } | undefined)?.inputResponses;
      if (responses && (k1 as string) in responses) {
        reachedWrite();
        await released;
      }
      return write(...args);
    });
    const stale = onB.update(taskId, { [k1!]: { action: 'accept', content: { approver: 'mallory' } } });
    await stalled;

    // Meanwhile K1 is answered through A, and the tool moves on to ask K2.
    await onA.update(taskId, { [k1!]: { action: 'accept', content: { approver: 'bob' } } });
    let waiting = await onA.get(taskId);
    for (let i = 0; i < 200 && !Object.keys(waiting.inputRequests ?? {}).some(key => key !== k1); i++) {
      await sleep(50);
      waiting = await onA.get(taskId);
    }
    const k2Requests = waiting.inputRequests ?? {};
    const [k2] = Object.keys(k2Requests);
    expect(k2).toBeDefined();
    expect(k2).not.toBe(k1);

    release();
    await stale.catch(() => undefined);
    await sleep(LEASE_MS);

    // K2's question is still open, and the tool never saw mallory's answer.
    expect(await onA.get(taskId)).toMatchObject({ status: 'input_required', inputRequests: k2Requests });
    expect(probe.runs.filter(run => run.tool === 'approveTwice').map(run => run.resumeData)).toEqual([
      undefined,
      { approver: 'bob' },
    ]);

    await onA.update(taskId, { [k2!]: { action: 'accept', content: { confirmed: true } } });
    expect(await waitFor(onA, taskId, 'completed')).toMatchObject({
      result: { content: [{ type: 'text', text: 'confirmed' }] },
    });
  });

  it('caps open tasks per client across instances sharing storage', async () => {
    const tasks = { tools: { waits: 'always' as const }, maxOpenTasksPerClient: 2 };
    // Keep alice's two tasks open until the limit has been checked; the lease-length wait alone can elapse first.
    let release!: () => void;
    probe.hold = new Promise(resolve => (release = resolve));
    const a = await instance(tasks);
    const b = await instance(tasks);
    const first = await call(a.url, 'waits');
    await call(a.url, 'waits');

    const refused = await rawRequest(b.url, {
      method: 'tools/call',
      params: { name: 'waits', arguments: {} },
      capabilities: { extensions: tasksCapabilityEntry() },
      headers: { 'x-test-user': 'alice', 'mcp-name': 'waits' },
    });
    expect(refused.json().result).toMatchObject({
      isError: true,
      content: [
        {
          type: 'text',
          text: 'Too many open tasks for this client (limit 2). Wait for one to finish or cancel one.',
        },
      ],
    });
    expect((await rows(b.mastra)).filter(row => row.toolName === 'mcp-server:tasks:waits')).toHaveLength(2);
    // Another client still gets a task on either instance.
    await call(b.url, 'waits', {}, { 'x-test-user': 'bob' });

    // A finished task frees its slot, on whichever instance the next call lands.
    release();
    await waitFor(await requester(b.url), first, 'completed');
    await call(b.url, 'waits');
  });

  it('stops a run on one instance when another instance cancels its task', async () => {
    const a = await instance({ tools: { hang: 'always' } });
    const b = await instance({ tools: { hang: 'always' } });
    const taskId = await call(a.url, 'hang');
    const onB = await requester(b.url);
    await waitFor(onB, taskId, 'working');
    await sleep(500);
    await onB.cancel(taskId);
    try {
      expect(await onB.get(taskId)).toMatchObject({ status: 'cancelled' });
      // Within one lease A's run has been aborted.
      await sleep(LEASE_MS);
      expect(probe.runs.filter(run => run.tool === 'hang')).toEqual([{ tool: 'hang', resumeData: 'aborted' }]);
    } finally {
      // `drain` skips the cancelled row, so stop A's run while storage is still open.
      const [row] = (await rows(a.mastra)).filter(r => r.toolName === 'mcp-server:tasks:hang');
      await a.mastra.backgroundTaskManager!.shutdown();
      const workflow = a.mastra.__getInternalWorkflow('__background-task');
      for (let i = 0; i < 100 && (await workflow.getWorkflowRunById(row!.id)); i++) await sleep(20);
    }
  });

  describe.each([
    { recover: true, when: 'starts after the crash', before: false },
    { recover: true, when: 'was already running', before: true },
    { recover: false, when: 'starts after the crash', before: false },
    { recover: false, when: 'was already running', before: true },
  ])('when a server dies mid-task (recover: $recover) and the next instance $when', ({ recover, before }) => {
    it(
      recover ? 'runs the tool again there and completes' : 'reports the task lost and never runs it again',
      async () => {
        const tasks = { tools: { crashy: { mode: 'always' as const, recover } } };
        let survivor = before ? await instance(tasks) : undefined;
        const dying = await child(recover);
        const taskId = await call(dying.url, 'crashy');
        await until(() => runsIn(counterFile) === 1);
        dying.process.kill('SIGKILL');

        survivor ??= await instance(tasks);
        const onSurvivor = await requester(survivor.url);
        if (recover) {
          const done = await waitFor(onSurvivor, taskId, 'completed');
          expect(done).toMatchObject({ result: { content: [{ type: 'text', text: 'recovered' }] } });
          expect(runsIn(counterFile)).toBe(2);
        } else {
          const lost = await waitFor(onSurvivor, taskId, 'failed');
          expect(lost).toMatchObject({ error: { code: -32603, message: TASK_LOST_MESSAGE } });
          // Another lease and sweep later, it still ran exactly once.
          await sleep(LEASE_MS * 2);
          expect(runsIn(counterFile)).toBe(1);
        }
      },
    );
  });

  // The peer is up before the task exists, and no client ever asks it about a task: only its own
  // sweep, started at registration, can notice the dead worker's row.
  it.each([
    { recover: true, status: 'completed', runs: 2 },
    { recover: false, status: 'failed', runs: 1 },
  ])(
    "settles a crashed instance's task on a peer that has served no task request (recover: $recover)",
    async ({ recover, status, runs }) => {
      const tasks = { tools: { crashy: { mode: 'always' as const, recover } } };
      const peer = await instance(tasks);
      const dying = await child(recover);
      await call(dying.url, 'crashy');
      await until(() => runsIn(counterFile) === 1);
      dying.process.kill('SIGKILL');

      const deadline = Date.now() + LEASE_MS * 5;
      let row = (await rows(peer.mastra))[0];
      while (row?.status !== status && Date.now() < deadline) {
        await sleep(100);
        row = (await rows(peer.mastra))[0];
      }
      expect(row?.status).toBe(status);
      if (!recover) expect(row?.error).toMatchObject({ message: TASK_LOST_MESSAGE });
      expect(runsIn(counterFile)).toBe(runs);
    },
  );

  it('runs a task again on a peer when its instance shuts down gracefully mid-task (recover: true)', async () => {
    const tasks = { tools: { crashy: { mode: 'always' as const, recover: true } } };
    // Up before the task exists, so core's own stale recovery on B never looks at its row again.
    const b = await instance(tasks);
    const a = await instance(tasks);
    const taskId = await call(a.url, 'crashy');
    await until(() => runsIn(counterFile) === 1);

    await a.mastra.backgroundTaskManager!.shutdown();
    expect((await rows(b.mastra))[0]).toMatchObject({ status: 'running' });

    const done = await waitFor(await requester(b.url), taskId, 'completed');
    expect(done).toMatchObject({ result: { content: [{ type: 'text', text: 'recovered' }] } });
    expect(runsIn(counterFile)).toBe(2);
  });

  it('fails a task when its instance shuts down gracefully mid-task, instead of running it again (recover: false)', async () => {
    const tasks = { tools: { crashy: { mode: 'always' as const, recover: false } } };
    const b = await instance(tasks);
    const a = await instance(tasks);
    await call(a.url, 'crashy');
    await until(() => runsIn(counterFile) === 1);

    await a.mastra.backgroundTaskManager!.shutdown();
    expect((await rows(b.mastra))[0]).toMatchObject({ status: 'failed' });

    await sleep(LEASE_MS * 2);
    expect((await rows(b.mastra))[0]).toMatchObject({ status: 'failed' });
    expect(runsIn(counterFile)).toBe(1);
  });

  it('hands the lease back on a graceful shutdown, so a peer runs the task again (recover: true)', async () => {
    const tasks = { tools: { crashy: { mode: 'always' as const, recover: true } } };
    const b = await instance(tasks);
    const a = await instance(tasks);
    const taskId = await call(a.url, 'crashy');
    await until(() => runsIn(counterFile) === 1);

    // A graceful stop hands the lease back: the row stays running, without an owner or a lease.
    await a.mastra.backgroundTaskManager!.shutdown();
    expect((await rows(b.mastra))[0]).toMatchObject({
      status: 'running',
      ownerId: undefined,
      leaseExpiresAt: undefined,
    });

    const done = await waitFor(await requester(b.url), taskId, 'completed');
    expect(done).toMatchObject({ result: { content: [{ type: 'text', text: 'recovered' }] } });
    expect(runsIn(counterFile)).toBe(2);
  });

  /** Spans go to the shared storage, as Studio reads them. */
  const traced = () => ({
    mastraExtra: {
      observability: new Observability({
        configs: { default: { serviceName: 'tasks', exporters: [new DefaultExporter({ maxBatchWaitMs: 20 })] } },
      }),
    },
  });

  /** Every stored span of every trace storage lists. */
  async function storedSpans(mastra: Mastra): Promise<SpanRecord[]> {
    const store = (await mastra.getStorage()!.getStore('observability'))!;
    await mastra.observability.getSelectedInstance({})?.flush();
    const { spans: roots } = await store.listTraces({ pagination: { page: 0, perPage: 100 } });
    const traces = await Promise.all(roots.map(root => store.getTrace({ traceId: root.traceId })));
    return traces.flatMap(trace => trace?.spans ?? []);
  }

  async function spanNamed(mastra: Mastra, name: string) {
    for (let i = 0; i < 100; i++) {
      const span = (await storedSpans(mastra)).find(span => span.name === name && span.endedAt);
      if (span) return span;
      await sleep(50);
    }
    throw new Error(`no stored span "${name}"`);
  }

  describe('tracing', () => {
    it('keeps an attempt recovered on a peer in the trace of the call that created the task', async () => {
      const tasks = { tools: { crashy: { mode: 'always' as const, recover: true } } };
      const b = await instance(tasks, traced());
      const a = await instance(tasks, traced());
      const taskId = await call(a.url, 'crashy');
      await until(() => runsIn(counterFile) === 1);
      await a.mastra.backgroundTaskManager!.shutdown();
      await waitFor(await requester(b.url), taskId, 'completed');

      const root = await spanNamed(b.mastra, 'tools/call crashy');
      const recovered = await spanNamed(b.mastra, 'task attempt crashy #2');
      expect(root).toMatchObject({ parentSpanId: null, metadata: { mcpTaskKey: taskKeyOf(taskId) } });
      expect(recovered).toMatchObject({
        traceId: root.traceId,
        parentSpanId: root.spanId,
        metadata: {
          mcpTaskKey: taskKeyOf(taskId),
          attempt: 2,
          resumed: false,
          recovered: true,
          mcpTaskStatus: 'completed',
        },
      });
    });

    it("lists a task's trace even when the instance that created it never flushes its spans again", async () => {
      const tasks = { tools: { crashy: { mode: 'always' as const, recover: true } } };
      const b = await instance(tasks, traced());
      // A batches spans for ten minutes: without the flush on task creation, nothing it records is stored,
      // as when it is killed within its exporter's batch window.
      const a = await instance(tasks, {
        mastraExtra: {
          observability: new Observability({
            configs: {
              default: { serviceName: 'tasks', exporters: [new DefaultExporter({ maxBatchWaitMs: 600_000 })] },
            },
          }),
        },
      });
      const taskId = await call(a.url, 'crashy');
      await until(() => runsIn(counterFile) === 1);
      await a.mastra.backgroundTaskManager!.shutdown();
      await waitFor(await requester(b.url), taskId, 'completed');

      const recovered = await spanNamed(b.mastra, 'task attempt crashy #2');
      const store = (await b.mastra.getStorage()!.getStore('observability'))!;
      const { spans: listed } = await store.listTraces({ pagination: { page: 0, perPage: 100 } });
      expect(listed).toEqual([
        expect.objectContaining({
          name: 'tools/call crashy',
          traceId: recovered.traceId,
          spanId: recovered.parentSpanId,
        }),
      ]);
      await a.mastra.observability.getSelectedInstance({})?.flush();
    });

    it('numbers and marks an attempt rerun after its server was killed, under a root that was already stored', async () => {
      const dying = await child(true, 'default', 'always', true);
      const taskId = await call(dying.url, 'crashy');
      await until(() => runsIn(counterFile) === 1);
      // Within the exporter's 5s batch: only what the server flushed on its own is stored.
      dying.process.kill('SIGKILL');
      const b = await instance({ tools: { crashy: { mode: 'always', recover: true } } }, traced());
      await waitFor(await requester(b.url), taskId, 'completed');

      const recovered = await spanNamed(b.mastra, 'task attempt crashy #2');
      const store = (await b.mastra.getStorage()!.getStore('observability'))!;
      const { spans: listed } = await store.listTraces({ pagination: { page: 0, perPage: 100 } });
      expect(listed).toEqual([
        expect.objectContaining({
          name: 'tools/call crashy',
          traceId: recovered.traceId,
          spanId: recovered.parentSpanId,
        }),
      ]);
      expect(recovered.metadata).toMatchObject({
        attempt: 2,
        resumed: false,
        recovered: true,
        mcpTaskStatus: 'completed',
      });
    });

    it('never stores a task id in a span', async () => {
      const tasks = { tools: { echo: 'always' as const, approve: 'always' as const, hang: 'always' as const } };
      const a = await instance(tasks, traced());
      const onA = await requester(a.url);
      const echoed = await call(a.url, 'echo', { text: 'hi' });
      const approved = await call(a.url, 'approve', { item: 'invoice' });
      const hung = await call(a.url, 'hang');
      await waitFor(onA, echoed, 'completed');
      const waiting = await waitFor(onA, approved, 'input_required');
      const [key] = Object.keys(waiting.inputRequests!);
      await onA.update(approved, { [key!]: { action: 'accept', content: { approver: 'bob' } } });
      await waitFor(onA, approved, 'completed');
      await waitFor(onA, hung, 'working');
      await onA.cancel(hung);
      await expect(onA.update('not-a-task', {})).rejects.toMatchObject({ code: -32602 });
      await spanNamed(a.mastra, 'task attempt approve #2');
      await spanNamed(a.mastra, 'task attempt hang #1');

      const stored = JSON.stringify(await storedSpans(a.mastra));
      expect(stored).toContain(taskKeyOf(echoed));
      for (const taskId of [echoed, approved, hung, 'not-a-task']) expect(stored).not.toContain(taskId);
    });
  });

  describe("an 'auto' task's first attempt, already running under its request", () => {
    const tasks = {
      tools: {
        counted: { mode: 'auto' as const, syncWindowMs: 50 },
        waits: { mode: 'auto' as const, syncWindowMs: 50 },
        hang: 'always' as const,
      },
    };

    it('is stopped by a cancel while its row waits for a slot', async () => {
      const a = await instance(tasks, { backgroundTasks: { perOwnerConcurrency: { 'mcp-server:tasks': 1 } } });
      const onA = await requester(a.url);
      await waitFor(onA, await call(a.url, 'hang'), 'working');
      const taskId = await call(a.url, 'waits');
      await until(() => probe.runs.some(run => run.tool === 'waits'));
      expect((await rows(a.mastra)).find(r => r.toolName === 'mcp-server:tasks:waits')).toMatchObject({
        status: 'pending',
      });

      await onA.cancel(taskId);
      expect(await onA.get(taskId)).toMatchObject({ status: 'cancelled' });
      await until(() => probe.runs.filter(run => run.tool === 'waits').length === 2, LEASE_MS / 3);
      expect(probe.runs.filter(run => run.tool === 'waits').map(run => run.resumeData)).toEqual(['start', 'aborted']);
    });

    it('is not run again by an idle instance', async () => {
      const a = await instance(tasks);
      await instance(tasks);
      const taskId = await call(a.url, 'counted');
      expect(await waitFor(await requester(a.url), taskId, 'completed')).toMatchObject({
        result: { content: [{ type: 'text', text: 'counted' }] },
      });
      expect(probe.runs.filter(run => run.tool === 'counted')).toHaveLength(1);
    });

    it('is not run again by an instance sweeping for stale tasks while its row waits for a slot', async () => {
      const a = await instance(tasks, { backgroundTasks: { perOwnerConcurrency: { 'mcp-server:tasks': 1 } } });
      const onA = await requester(a.url);
      const hung = await call(a.url, 'hang');
      await waitFor(onA, hung, 'working');
      // B starts while A holds a live lease, so it keeps re-running its stale-task sweep.
      await instance(tasks);
      const taskId = await call(a.url, 'counted');
      await sleep(LEASE_MS * 2);
      expect(probe.runs.filter(run => run.tool === 'counted')).toHaveLength(1);
      // Once A has a slot, the row takes the attempt's outcome instead of running the tool again.
      await onA.cancel(hung);
      expect(await waitFor(onA, taskId, 'completed')).toMatchObject({
        result: { content: [{ type: 'text', text: 'counted' }] },
      });
      expect(probe.runs.filter(run => run.tool === 'counted')).toHaveLength(1);
    });

    it.each([
      { slot: 'free', slots: 'default' },
      { slot: 'taken', slots: 'oneSlot' },
    ])(
      'is reported lost, and never run by a peer, when its server dies (recover: false, slot $slot)',
      async ({ slots }) => {
        const survivor = await instance({ tools: { crashy: { mode: 'auto', recover: false }, hang: 'always' } });
        const dying = await child(false, slots, 'auto');
        const onDying = await requester(dying.url);
        if (slots === 'oneSlot') await waitFor(onDying, await call(dying.url, 'hang'), 'working');
        const taskId = await call(dying.url, 'crashy');
        await until(() => runsIn(counterFile) === 1);
        const row = (await rows(survivor.mastra)).find(r => r.toolName === 'mcp-server:tasks:crashy')!;
        // With the slot taken, the row waits pinned to the dying server while its attempt runs.
        expect(row.status).toBe(slots === 'oneSlot' ? 'pending' : 'running');
        expect(row.ownerId).toBeDefined();
        dying.process.kill('SIGKILL');

        const lost = await waitFor(await requester(survivor.url), taskId, 'failed');
        expect(lost).toMatchObject({ error: { code: -32603, message: TASK_LOST_MESSAGE } });
        await sleep(LEASE_MS * 2);
        expect(runsIn(counterFile)).toBe(1);
      },
    );
  });

  it('runs a task that was still queued on an instance that died, on a peer already up', async () => {
    // Up before the task exists, so its own start-up recovery can't be what finds it.
    const survivor = await instance({ tools: { approve: 'always', hang: 'always' } });
    const dying = await child(false, 'oneSlot');
    const onDying = await requester(dying.url);
    await waitFor(onDying, await call(dying.url, 'hang'), 'working');
    const taskId = await call(dying.url, 'approve', { item: 'invoice' });
    const queued = (await rows(survivor.mastra)).find(r => r.toolName === 'mcp-server:tasks:approve')!;
    expect(queued).toMatchObject({ status: 'pending' });
    expect(queued.ownerId).toBeFalsy();

    dying.process.kill('SIGKILL');
    expect(await waitFor(await requester(survivor.url), taskId, 'input_required')).toMatchObject({
      inputRequests: expect.any(Object),
    });
    expect(probe.runs.filter(run => run.tool === 'approve')).toEqual([{ tool: 'approve', resumeData: undefined }]);
  });

  it('never runs a Mastra tool named like the MCP tool for a task row no MCP server serves', async () => {
    const plain = vi.fn(async () => 'plain tool ran');
    const dying = await child(false, 'oneSlot');
    const onDying = await requester(dying.url);
    await waitFor(onDying, await call(dying.url, 'hang'), 'working');
    const taskId = await call(dying.url, 'approve', { item: 'invoice' });
    dying.process.kill('SIGKILL');

    // A worker with the same storage but not the MCP server, and its own tool called `approve`.
    const worker = new Mastra({
      logger: false,
      storage: new LibSQLStore({ id: 'tasks', url: db }),
      backgroundTasks: { enabled: true, leaseDurationMs: LEASE_MS },
      tools: {
        approve: createTool({ id: 'approve', description: 'Not the MCP tool', inputSchema: z.any(), execute: plain }),
      },
    });
    instances.push({
      url: new URL('http://unused'),
      server: undefined as never,
      mastra: worker,
      close: () => worker.shutdown(),
    });
    let row: BackgroundTask | undefined;
    for (let i = 0; i < 100; i++) {
      row = (await rows(worker)).find(r => r.toolName === 'mcp-server:tasks:approve');
      if (row?.status === 'failed') break;
      await sleep(100);
    }
    expect(row).toMatchObject({ status: 'failed' });
    expect(plain).not.toHaveBeenCalled();
    void taskId;
  });

  it('resumes an answered task whose queued resume was lost with its instance', async () => {
    const a = await child(false, 'oneSlot');
    const onA = await requester(a.url);
    const taskId = await call(a.url, 'approve', { item: 'invoice' });
    const waiting = await waitFor(onA, taskId, 'input_required');
    const [key] = Object.keys(waiting.inputRequests ?? {});
    // A's only slot is now held by a task that never ends.
    await waitFor(onA, await call(a.url, 'hang'), 'working');
    // With no slot free, the answer is acknowledged and its resume queued in A's memory.
    await onA.update(taskId, { [key!]: { action: 'accept', content: { approver: 'bob' } } });

    a.process.kill('SIGKILL');
    const b = await instance({ tools: { approve: 'always', hang: 'always' } });
    const answered = (await rows(b.mastra)).find(row => row.toolName === 'mcp-server:tasks:approve')!;
    expect(answered.status).toBe('suspended');
    expect(answered.metadata).toMatchObject({ inputResponses: { [key!]: { action: 'accept' } } });
    const done = await waitFor(await requester(b.url), taskId, 'completed');
    expect(done).toMatchObject({ result: { content: [{ type: 'text', text: 'invoice approved by bob' }] } });
    expect(probe.runs.filter(run => run.tool === 'approve')).toEqual([
      { tool: 'approve', resumeData: { approver: 'bob' } },
    ]);
  });

  it('fails a task waiting for input past its TTL, and cleanup deletes a finished task at its TTL', async () => {
    const a = await instance({
      tools: { approve: { mode: 'always', ttlMs: 500 }, echo: { mode: 'always', ttlMs: 500 } },
    });
    const onA = await requester(a.url);
    const waitingId = await call(a.url, 'approve', { item: 'invoice' });
    const waiting = await waitFor(onA, waitingId, 'input_required');
    const echoed = await call(a.url, 'echo', { text: 'hi' });
    await waitFor(onA, echoed, 'completed');

    // The sweep runs once per lease.
    await sleep(LEASE_MS + 1_000);
    const expired = (await rows(a.mastra)).find(row => row.toolName === 'mcp-server:tasks:approve')!;
    expect(expired).toMatchObject({ status: 'failed', error: { message: TASK_EXPIRED_MESSAGE } });
    expect(await onA.get(waitingId)).toMatchObject({ status: 'failed', error: { message: TASK_EXPIRED_MESSAGE } });
    // A late answer is not taken.
    const [key] = Object.keys(waiting.inputRequests ?? {});
    await onA.update(waitingId, { [key!]: { action: 'accept', content: { approver: 'bob' } } });
    expect(probe.runs.filter(run => run.tool === 'approve' && run.resumeData)).toHaveLength(0);

    await a.mastra.backgroundTaskManager!.cleanup();
    expect((await rows(a.mastra)).map(row => row.toolName)).toEqual(['mcp-server:tasks:approve']);
    await expect(onA.get(echoed)).rejects.toMatchObject({ code: -32602 });
  });

  it('checks FGA on an attempt resumed on another instance against the caller read back from storage', async () => {
    const checked: unknown[] = [];
    const fga = {
      check: vi.fn(),
      filterAccessible: vi.fn(),
      require: vi.fn(async (user: { id: string }, params: { resource: { type: string; id: string } }) => {
        // Only the MCP server's own tool resource; core's tool-level check is a separate resource.
        if (!params.resource.id.startsWith('[')) return;
        checked.push(user);
        if (user.id !== 'alice') throw new FGADeniedError(user, params.resource, MastraFGAPermissions.TOOLS_EXECUTE);
      }),
    };
    const options = {
      extra: { mapAuthInfoToUser: ({ authInfo }: { authInfo: { clientId: string } }) => new User(authInfo.clientId) },
      mastraExtra: { server: { fga } },
    };
    const a = await instance({ tools: { approve: 'always' } }, options);
    const b = await instance({ tools: { approve: 'always' } }, options);

    const taskId = await call(a.url, 'approve', { item: 'invoice' });
    const onB = await requester(b.url);
    const waiting = await waitFor(onB, taskId, 'input_required');
    const [key] = Object.keys(waiting.inputRequests ?? {});
    // Answering through B runs the resume on B, from the row alone.
    await onB.update(taskId, { [key!]: { action: 'accept', content: { approver: 'bob' } } });
    expect(await waitFor(onB, taskId, 'completed')).toMatchObject({
      result: { content: [{ type: 'text', text: 'invoice approved by bob' }] },
    });
    expect(checked[0]).toBeInstanceOf(User);
    const resumed = checked.at(-1);
    expect(resumed).toEqual({ id: 'alice' });
    expect(Object.getPrototypeOf(resumed)).toBe(Object.prototype);
  });

  it('keeps task rows out of agents, resource-scoped listings and plaintext, and passes them to global hooks', async () => {
    const completed: BackgroundTask[] = [];
    const agent = new Agent({ id: 'helper', name: 'helper', instructions: 'help', model: 'openai/gpt-4o-mini' });
    const a = await instance(
      { tools: { echo: 'always' } },
      {
        backgroundTasks: { onTaskComplete: task => void completed.push(task) },
        mastraExtra: { agents: { helper: agent } },
      },
    );
    const taskId = await call(a.url, 'echo', { text: 'hi' });
    await waitFor(await requester(a.url), taskId, 'completed');
    await until(() => completed.length > 0, 5_000);

    const manager = a.mastra.backgroundTaskManager!;
    expect((await manager.listTasks({ agentId: 'helper' })).tasks).toEqual([]);
    // A route scoped to a Mastra resource (here, the caller's own name) sees no MCP rows.
    expect((await manager.listTasks({ resourceId: 'alice' })).tasks).toEqual([]);

    // Unscoped readers and hooks get the row, but nothing that would let them act as the caller.
    const [row] = (await manager.listTasks({})).tasks;
    expect(row).toMatchObject({ agentId: 'mcp-server:tasks', toolName: 'mcp-server:tasks:echo' });
    expect(row!.threadId).toBeUndefined();
    expect(completed[0]).toMatchObject({ id: row!.id, agentId: 'mcp-server:tasks' });
    for (const seen of [row, completed[0]]) {
      const text = JSON.stringify(seen);
      expect(text).not.toContain(taskId);
      expect(text).not.toContain('alice-token');
    }
  });

  it("stores neither the task id, the bearer token nor the caller's principal, and still serves the task to that caller alone", async () => {
    const tasks = { tools: { approve: 'always' as const }, workflows: { approval: 'always' as const } };
    const extra = { workflows: { approval: makeApproval(probe) }, agents: { researcher: makeResearcher() } };
    const a = await instance({ ...tasks, agents: { researcher: 'always' } }, { extra });
    const b = await instance({ ...tasks, agents: { researcher: 'always' } }, { extra });
    const taskId = await call(a.url, 'approve', { item: 'invoice' });
    const waiting = await waitFor(await requester(b.url), taskId, 'input_required');
    const workflowTask = await call(a.url, 'run_approval', { release: 'v6' });
    await waitFor(await requester(b.url), workflowTask, 'input_required');
    const agentTask = await call(a.url, 'ask_researcher', { message: 'look' });
    await waitFor(await requester(b.url), agentTask, 'completed');

    // What `principalOf` resolves for alice's token (no subject, no user).
    const principal = `alice:token:${createHash('sha256').update('alice-token').digest('base64url')}`;
    const all = await rows(a.mastra);
    expect(all.map(row => row.toolName).sort()).toEqual([
      'mcp-server:tasks:approve',
      'mcp-server:tasks:ask_researcher',
      'mcp-server:tasks:run_approval',
    ]);
    for (const row of all) {
      expect(row.resourceId).toMatch(/^mcp-server:tasks:/);
      for (const stored of [row.resourceId, row.metadata, row.args, row]) {
        const text = JSON.stringify(stored);
        for (const id of [taskId, workflowTask, agentTask]) expect(text).not.toContain(id);
        expect(text).not.toContain('alice-token');
        expect(text).not.toContain(principal);
      }
    }
    // Cancelling the workflow task by its hashed row still reaches the run waiting for input.
    await (await requester(b.url)).cancel(workflowTask);
    await vi.waitFor(async () => {
      const { runs } = await a.mastra.getWorkflow('approval').listWorkflowRuns();
      expect((await a.mastra.getWorkflow('approval').getWorkflowRunById(runs[0]!.runId))!.status).toBe('canceled');
    });

    // Another caller gets the same "not found" from either instance, and can't answer or cancel.
    const [key] = Object.keys(waiting.inputRequests ?? {});
    for (const url of [a.url, b.url]) {
      const asBob = await requester(url, 'bob');
      await expect(asBob.get(taskId)).rejects.toMatchObject({ code: -32602 });
      await expect(
        asBob.update(taskId, { [key!]: { action: 'accept', content: { approver: 'bob' } } }),
      ).rejects.toMatchObject({ code: -32602 });
      await expect(asBob.cancel(taskId)).rejects.toMatchObject({ code: -32602 });
    }
    expect(await waitFor(await requester(a.url), taskId, 'input_required')).toMatchObject({ status: 'input_required' });
  });

  it.each([
    { form: 'subject', headers: { 'x-test-sub': 'sub-123' }, label: 'alice:sub:sub-123' },
    { form: 'user id', headers: {}, label: 'alice:user:user-alice', mapsUser: true },
    {
      form: 'token',
      headers: {},
      label: `alice:token:${createHash('sha256').update('alice-token').digest('base64url').slice(0, 8)}`,
    },
  ])('labels the row with the client that sent the task ($form)', async ({ headers, label, mapsUser }) => {
    const a = await instance(
      { tools: { echo: 'always' }, workflows: { approval: 'always' }, agents: { researcher: 'always' } },
      {
        extra: {
          workflows: { approval: makeApproval(probe) },
          agents: { researcher: makeResearcher() },
          ...(mapsUser && {
            mapAuthInfoToUser: ({ authInfo }: { authInfo: { clientId: string } }) => ({
              id: `user-${authInfo.clientId}`,
            }),
          }),
        },
      },
    );
    const tasks = await requester(a.url, 'alice', headers);
    await waitFor(tasks, await call(a.url, 'echo', { text: 'hi' }, headers), 'completed');
    await waitFor(tasks, await call(a.url, 'run_approval', { release: 'v7' }, headers), 'input_required');
    await waitFor(tasks, await call(a.url, 'ask_researcher', { message: 'look' }, headers), 'completed');
    const all = await rows(a.mastra);
    expect(all.map(row => row.toolName).sort()).toEqual([
      'mcp-server:tasks:ask_researcher',
      'mcp-server:tasks:echo',
      'mcp-server:tasks:run_approval',
    ]);
    for (const row of all) {
      expect(row.metadata).toMatchObject({ clientLabel: label });
      expect(JSON.stringify(row)).not.toContain('alice-token');
    }
  });

  /**
   * A server added to a running Mastra instance, so a test can change the storage first and watch
   * the logger from registration on: the store is chosen, and its warnings logged, from there.
   */
  async function addedLater(
    tasks: MCPServerConfig['tasks'],
    { key, before }: { key?: string; before?: (mastra: Mastra) => Promise<void> } = {},
  ) {
    const server = new MCPServer({ name: 'Tasks', version: '1.0.0', tools: makeTools(probe, counterFile), tasks });
    const mastra = new Mastra({
      logger: false,
      storage: new LibSQLStore({ id: 'tasks', url: db }),
      backgroundTasks: { enabled: true, leaseDurationMs: LEASE_MS },
    });
    await before?.(mastra);
    const warn = vi.spyOn((server as unknown as { logger: { warn: (...args: unknown[]) => void } }).logger, 'warn');
    const list = vi.spyOn(mastra.backgroundTaskManager!, 'listTasks');
    mastra.addMCPServer(server, key);
    // addMCPServer may swap in Mastra's logger; watch whichever the server ends up with.
    const logger = (server as unknown as { logger: { warn: (...args: unknown[]) => void } }).logger;
    const warns = vi.isMockFunction(logger.warn) ? warn : vi.spyOn(logger, 'warn');
    const served = await serveHTTP(server, { auth: () => authFor('alice') });
    const created: Instance = {
      url: served.url,
      server,
      mastra,
      close: async () => (await served.close(), await mastra.shutdown()),
    };
    instances.push(created);
    const sweeps = () => list.mock.calls.filter(([filter]) => filter?.agentId === `mcp-server:${server.id}`);
    return { ...created, warn: warns, sweeps };
  }

  it('keeps tasks in memory, with a warning at registration, when the storage cannot expire rows', async () => {
    const a = await addedLater(
      { tools: { echo: 'always' } },
      {
        key: 'tasks',
        // What an adapter predating per-row expiry reports.
        before: async mastra => {
          const storage = await mastra.backgroundTaskManager!.getStorage();
          Object.defineProperty(storage, 'supportsTaskExpiry', { value: false });
        },
      },
    );
    await vi.waitFor(() =>
      expect(a.warn).toHaveBeenCalledWith(expect.stringContaining('does not support task expiry')),
    );
    // The in-memory store starts no sweep of storage.
    await sleep(LEASE_MS * 1.5);
    expect(a.sweeps()).toEqual([]);

    const taskId = await call(a.url, 'echo', { text: 'hi' });
    await waitFor(await requester(a.url), taskId, 'completed');
    expect(await rows(a.mastra)).toEqual([]);
  });

  it('chooses the store again on each task request while storage is unreachable, from registration on', async () => {
    let down = true;
    const a = await addedLater(
      { tools: { echo: 'always' } },
      {
        key: 'tasks',
        before: async mastra => {
          const manager = mastra.backgroundTaskManager!;
          const getStorage = manager.getStorage.bind(manager);
          vi.spyOn(manager, 'getStorage').mockImplementation(() =>
            down ? Promise.reject(new Error('storage unreachable')) : getStorage(),
          );
        },
      },
    );
    await expect(call(a.url, 'echo', { text: 'first' })).rejects.toThrow();

    down = false;
    const taskId = await call(a.url, 'echo', { text: 'second' });
    await waitFor(await requester(a.url), taskId, 'completed');
    expect(await rows(a.mastra)).toHaveLength(1);
  });

  it('sweeps from registration, and stops when the server closes', async () => {
    const a = await addedLater({ tools: { echo: 'always' } }, { key: 'tasks' });
    await vi.waitFor(() => expect(a.sweeps().length).toBeGreaterThan(0), { timeout: LEASE_MS * 2 });

    await a.server.close();
    const swept = a.sweeps().length;
    await sleep(LEASE_MS * 1.5);
    expect(a.sweeps().length).toBe(swept);
  });

  it('does not sweep storage for a server with tasks off', async () => {
    const a = await addedLater(undefined, { key: 'tasks' });
    await sleep(LEASE_MS * 1.5);
    expect(a.sweeps()).toEqual([]);
  });

  it('warns when tasks are kept in storage under an id generated for this process', async () => {
    const a = await addedLater({ tools: { echo: 'always' } });
    await vi.waitFor(() => expect(a.warn).toHaveBeenCalledWith(expect.stringContaining('generated id')));
  });

  it('keeps new tasks in Mastra storage once a server that served tasks in memory is registered, and still serves the earlier ones', async () => {
    const server = new MCPServer({
      name: 'Tasks',
      version: '1.0.0',
      tools: makeTools(probe, counterFile),
      tasks: { tools: { approve: 'always', echo: 'always' } },
    });
    const served = await serveHTTP(server, { auth: () => authFor('alice') });
    const mastra = new Mastra({
      logger: false,
      storage: new LibSQLStore({ id: 'tasks', url: db }),
      backgroundTasks: { enabled: true, leaseDurationMs: LEASE_MS },
    });
    instances.push({
      url: served.url,
      server,
      mastra,
      close: async () => (await served.close(), await mastra.shutdown()),
    });
    const tasks = await requester(served.url);

    // Before registration there is no Mastra to keep tasks in: they live in memory.
    const waiting = await call(served.url, 'approve', { item: 'invoice' });
    const cancelled = await call(served.url, 'approve', { item: 'refund' });
    const { inputRequests } = await waitFor(tasks, waiting, 'input_required');
    await waitFor(tasks, cancelled, 'input_required');

    mastra.addMCPServer(server, 'tasks');
    const later = await call(served.url, 'echo', { text: 'hi' });
    await waitFor(tasks, later, 'completed');
    expect((await rows(mastra)).map(row => row.toolName)).toEqual(['mcp-server:tasks:echo']);

    // The tasks created in memory are still read, answered and cancelled there.
    const [key] = Object.keys(inputRequests ?? {});
    await tasks.update(waiting, { [key!]: { action: 'accept', content: { approver: 'bob' } } });
    expect(await waitFor(tasks, waiting, 'completed')).toMatchObject({
      result: { content: [{ type: 'text', text: 'invoice approved by bob' }] },
    });
    await tasks.cancel(cancelled);
    await waitFor(tasks, cancelled, 'cancelled');
    expect(await rows(mastra)).toHaveLength(1);
  });

  it('uses the store passed in over Mastra background tasks', async () => {
    const store = new InMemoryMCPTaskStore();
    const a = await instance({ tools: { echo: 'always' }, store });
    const taskId = await call(a.url, 'echo', { text: 'hi' });
    await waitFor(await requester(a.url), taskId, 'completed');
    expect(await rows(a.mastra)).toEqual([]);
    store.close();
  });

  describe('workflow tasks', () => {
    const tasks = { workflows: { approval: 'always' as const, nightly: 'always' as const, slow: 'always' as const } };
    const workflowInstance = (options: { mastraExtra?: Record<string, unknown> } = {}) =>
      instance(tasks, {
        ...options,
        extra: {
          workflows: {
            approval: makeApproval(probe),
            nightly: makeNightly(`${counterFile}.nightly`),
            slow: makeSlow(probe),
          },
        },
      });
    const stepRuns = (step: string) => probe.runs.filter(run => run.tool === step);
    // The run a killed server held lapses sooner.
    const shortLeases = { MASTRA_AGENT_THREAD_LEASE_TTL_MS: '3000' };
    /** A short scan interval, for an instance whose loop must look again at a run that looked live at boot. */
    const scanningSoon = ({ mastraExtra, ...options }: { mastraExtra?: Record<string, unknown> } = {}) => ({
      ...options,
      mastraExtra: { ...mastraExtra, recovery: { workflowScanIntervalMs: 2_000 } },
    });

    /** Starts the workers, and with them the recovery loop, and the boot-time restart, as a deployed server does. */
    async function bootLikeServer(mastra: Mastra) {
      await mastra.startWorkers();
      // Not awaited, as the server's boot handler doesn't; the call logs its failures and never rejects.
      void mastra.restartAllActiveWorkflowRuns();
    }

    async function onlyRun(mastra: Mastra, key: string) {
      const workflow = mastra.getWorkflow(key);
      const { runs, total } = await workflow.listWorkflowRuns();
      expect(total).toBe(1);
      return (await workflow.getWorkflowRunById(runs[0]!.runId))!;
    }

    // B leaves a running run alone, since a `canceled` written from B would only be overwritten by
    // A's run. Core aborts A's attempt once its row reads cancelled, and A then cancels its own run.
    it('stops a running run on one instance when another instance cancels its task', async () => {
      const a = await workflowInstance();
      const b = await workflowInstance();
      const taskId = await call(a.url, 'run_slow');
      const onB = await requester(b.url);
      await vi.waitFor(async () => expect((await onlyRun(a.mastra, 'slow')).status).toBe('running'));
      await onB.cancel(taskId);
      expect(await onB.get(taskId)).toMatchObject({ status: 'cancelled' });
      await sleep(LEASE_MS * 2);
      expect(stepRuns('long')).toEqual([{ tool: 'long', resumeData: 'aborted' }]);
      expect((await onlyRun(a.mastra, 'slow')).status).toBe('canceled');
    });

    /** The stored spans of one trace. */
    async function traceOf(mastra: Mastra, traceId: string) {
      const store = (await mastra.getStorage()!.getStore('observability'))!;
      return (await store.getTrace({ traceId }))?.spans ?? [];
    }

    it('keeps a workflow task answered on a peer in one trace: the run, tasks/update, and the run resumed there', async () => {
      const a = await workflowInstance(traced());
      const b = await workflowInstance(traced());
      const taskId = await call(a.url, 'run_approval', { release: 'v6' });
      const onB = await requester(b.url);
      const waiting = await waitFor(onB, taskId, 'input_required');
      const [key] = Object.keys(waiting.inputRequests!);
      await onB.update(taskId, { [key!]: { action: 'accept', content: { approver: 'bob' } } });
      await waitFor(onB, taskId, 'completed');

      const root = await spanNamed(b.mastra, 'tools/call run_approval');
      const resumedOnB = await spanNamed(b.mastra, 'task attempt run_approval #2');
      const resumedRun = await spanNamed(b.mastra, "workflow run: 'approval' (resumed)");
      await a.mastra.observability.getSelectedInstance({})?.flush();
      const run = await spanNamed(a.mastra, "workflow run: 'approval'");
      const update = await spanNamed(b.mastra, 'tasks/update');
      expect(root).toMatchObject({ parentSpanId: null, metadata: { mcpTaskKey: taskKeyOf(taskId) } });
      expect(run).toMatchObject({ traceId: root.traceId });
      expect(update).toMatchObject({ traceId: root.traceId, parentSpanId: root.spanId });
      expect(resumedOnB).toMatchObject({
        traceId: root.traceId,
        parentSpanId: root.spanId,
        metadata: { attempt: 2, resumed: true, mcpTaskStatus: 'completed' },
      });
      expect(resumedRun).toMatchObject({ traceId: root.traceId, parentSpanId: resumedOnB.spanId });
      // One trace for the whole task, and the task id in none of its spans.
      expect((await storedSpans(b.mastra)).filter(span => span.traceId !== root.traceId)).toEqual([]);
      expect(JSON.stringify(await traceOf(b.mastra, root.traceId))).not.toContain(taskId);
    });

    it('leaves a run alone when its server shuts down mid-step, so the task completes with it on a peer', async () => {
      const a = await workflowInstance(traced());
      const b = await workflowInstance(traced());
      const taskId = await call(a.url, 'run_slow');
      await vi.waitFor(async () => expect((await onlyRun(b.mastra, 'slow')).status).toBe('running'));
      // A shuts down its background tasks (as `mastra.shutdown()` does first): that aborts A's
      // attempt and releases its lease, which is not a cancel, so the run must go on.
      await a.mastra.backgroundTaskManager!.shutdown();
      // As the deployer does on boot: continues the run once A's run lease lapses.
      await b.mastra.restartAllActiveWorkflowRuns();
      const done = await waitFor(await requester(b.url), taskId, 'completed', 60_000);
      expect(done.result).toMatchObject({ isError: false });
      expect((await onlyRun(b.mastra, 'slow')).status).toBe('success');

      // The peer follows the run in the task's trace, which the run itself never left.
      const root = await spanNamed(b.mastra, 'tools/call run_slow');
      const followed = await spanNamed(b.mastra, 'task attempt run_slow #2');
      await a.mastra.observability.getSelectedInstance({})?.flush();
      const run = await spanNamed(a.mastra, "workflow run: 'slow'");
      expect(followed).toMatchObject({
        traceId: root.traceId,
        parentSpanId: root.spanId,
        metadata: { attempt: 2, recovered: true, mcpTaskStatus: 'completed' },
      });
      expect(run).toMatchObject({ traceId: root.traceId });
    }, 90_000);

    it('leaves a run alone when its server loses the task to another worker, so the task still completes', async () => {
      const a = await workflowInstance();
      const taskId = await call(a.url, 'run_slow');
      await vi.waitFor(async () => expect((await onlyRun(a.mastra, 'slow')).status).toBe('running'));
      // Another worker takes the row over: A's heartbeat aborts A's attempt as superseded.
      const [row] = (await rows(a.mastra)).filter(r => r.toolName === 'mcp-server:tasks:run_slow');
      const storage = await a.mastra.backgroundTaskManager!.getStorage();
      await storage.updateTask(row!.id, { ownerId: 'someone-else', leaseExpiresAt: new Date(Date.now() + LEASE_MS) });

      // That worker never renews, so the row is reclaimed and the task follows the run again.
      const done = await waitFor(await requester(a.url), taskId, 'completed', 30_000);
      expect(done.result).toMatchObject({ isError: false });
      expect((await onlyRun(a.mastra, 'slow')).status).toBe('success');
      expect(stepRuns('long')).toEqual([{ tool: 'long', resumeData: 'done' }]);
    });

    it('asks on one instance for a run another started, and resumes that run once with the answer', async () => {
      const a = await workflowInstance();
      const b = await workflowInstance();
      const taskId = await call(a.url, 'run_approval', { release: 'v2' });
      const onB = await requester(b.url);
      const waiting = await waitFor(onB, taskId, 'input_required');
      const [key] = Object.keys(waiting.inputRequests ?? {});
      await onB.update(taskId, { [key!]: { action: 'accept', content: { approver: 'bob' } } });

      const done = await waitFor(await requester(a.url), taskId, 'completed');
      expect(JSON.parse((done.result as any).content[0].text)).toMatchObject({
        status: 'success',
        result: { outcome: 'v2 approved by bob' },
      });
      expect(stepRuns('prepare')).toHaveLength(1);
      expect(stepRuns('ask').map(run => run.resumeData)).toEqual([undefined, { approver: 'bob' }]);
      expect((await onlyRun(b.mastra, 'approval')).status).toBe('success');
    });

    it('resumes the run once when two instances take the same answer at once', async () => {
      const a = await workflowInstance();
      const b = await workflowInstance();
      const onA = await requester(a.url);
      const onB = await requester(b.url);
      const taskId = await call(a.url, 'run_approval', { release: 'v3' });
      const [key] = Object.keys((await waitFor(onA, taskId, 'input_required')).inputRequests ?? {});
      const answer = { [key!]: { action: 'accept' as const, content: { approver: 'bob' } } };
      await Promise.allSettled([onA.update(taskId, answer), onB.update(taskId, answer)]);

      const done = await waitFor(onA, taskId, 'completed');
      // The losing resume follows the winner's run instead of failing the task.
      expect(JSON.parse((done.result as any).content[0].text)).toMatchObject({
        status: 'success',
        result: { outcome: 'v3 approved by bob' },
      });
      expect(stepRuns('ask').map(run => run.resumeData)).toEqual([undefined, { approver: 'bob' }]);
      expect(stepRuns('prepare')).toHaveLength(1);
    });

    it('follows a run resumed outside MCP instead of resuming it again when the answer arrives', async () => {
      const a = await workflowInstance();
      const onA = await requester(a.url);
      const taskId = await call(a.url, 'run_approval', { release: 'v5' });
      const [key] = Object.keys((await waitFor(onA, taskId, 'input_required')).inputRequests ?? {});
      // Someone answers in Studio first.
      const { runs } = await a.mastra.getWorkflow('approval').listWorkflowRuns();
      const run = await a.mastra.getWorkflow('approval').createRun({ runId: runs[0]!.runId });
      await run.resume({ step: 'ask', resumeData: { approver: 'studio' } });

      await onA.update(taskId, { [key!]: { action: 'accept', content: { approver: 'bob' } } });
      const done = await waitFor(onA, taskId, 'completed');
      expect(done.result).toMatchObject({ isError: false });
      expect(JSON.parse((done.result as any).content[0].text)).toMatchObject({
        status: 'success',
        result: { outcome: 'v5 approved by studio' },
      });
      expect(stepRuns('ask').map(r => r.resumeData)).toEqual([undefined, { approver: 'studio' }]);
    });

    it('cancels a run waiting for input from the instance that did not start it', async () => {
      const a = await workflowInstance();
      const b = await workflowInstance();
      const taskId = await call(a.url, 'run_approval', { release: 'v4' });
      const onB = await requester(b.url);
      await waitFor(onB, taskId, 'input_required');
      await onB.cancel(taskId);
      expect((await onB.get(taskId)).status).toBe('cancelled');
      await vi.waitFor(async () => expect((await onlyRun(a.mastra, 'approval')).status).toBe('canceled'));
    });

    // The boot sweep restarts a crashed run as a trace of its own, by design (durable workflows cover
    // tracing across a crash); the task's attempt that follows the run stays in the task's trace.
    it('keeps the attempt following a run that workflow recovery restarted in the task trace', async () => {
      const stepsFile = `${counterFile}.nightly`;
      const dying = await child(false, 'default', 'always', true, shortLeases);
      const taskId = await call(dying.url, 'run_nightly', { day: 'tuesday' });
      await until(() => stepsIn(stepsFile).includes('crunch'));
      dying.process.kill('SIGKILL');

      const survivor = await workflowInstance(scanningSoon(traced()));
      await bootLikeServer(survivor.mastra);
      await waitFor(await requester(survivor.url), taskId, 'completed', 50_000);
      const root = await spanNamed(survivor.mastra, 'tools/call run_nightly');
      const followed = await spanNamed(survivor.mastra, 'task attempt run_nightly #2');
      expect(followed).toMatchObject({ traceId: root.traceId, metadata: { recovered: true } });
      // Any trace the restarted run records is its own, so only check that it was recorded.
      await spanNamed(survivor.mastra, "workflow run: 'nightly'");
    }, 90_000);

    it('completes a run whose server died mid-step once workflow recovery continues it, without running it twice', async () => {
      const stepsFile = `${counterFile}.nightly`;
      const dying = await child(false, 'default', 'always', false, shortLeases);
      const taskId = await call(dying.url, 'run_nightly', { day: 'monday' });
      await until(() => stepsIn(stepsFile).includes('crunch'));
      dying.process.kill('SIGKILL');

      // The next instance boots like a deployed server: Mastra recovers the workflow runs it finds.
      const survivor = await workflowInstance(scanningSoon());
      await bootLikeServer(survivor.mastra);
      const done = await waitFor(await requester(survivor.url), taskId, 'completed', 50_000);
      expect(done.result).toMatchObject({ isError: false });
      expect(JSON.parse((done.result as any).content[0].text)).toMatchObject({
        status: 'success',
        result: { summary: 'crunched monday' },
      });
      expect((await onlyRun(survivor.mastra, 'nightly')).status).toBe('success');
      // `fetch` finished before the crash and is not run again; the interrupted step runs again.
      expect(stepsIn(stepsFile)).toEqual(['fetch', 'crunch', 'crunch']);
    }, 90_000);
  });
});
