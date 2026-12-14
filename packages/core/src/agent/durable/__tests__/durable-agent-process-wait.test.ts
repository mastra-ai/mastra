/**
 * Opt-in durable process waits, end to end (#33207).
 *
 * A managed agent that starts a long background command should not spend model steps and wall-clock
 * polling it. With `processWait: { mode: 'suspend' }` the run parks on the process's exit and is
 * resumed with that process's identity, so one real process outlives the wait and is read back
 * authoritatively on resume.
 *
 * A true cross-worker restart cannot re-attach to a process the previous worker spawned in memory
 * (the tool then fails closed with the existing "No background process found" message, covered in
 * process-external-wait.test.ts). What is covered here is a *cold agent*: the run registry is
 * cleared and the agent is rebuilt over the same storage and the same sandbox host, which is what a
 * resumed run looks like when the sandbox outlives the worker that parked it.
 */
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import type { LanguageModelV2StreamPart } from '@ai-sdk/provider-v5';
import { MockLanguageModelV2, convertArrayToReadableStream } from '@internal/ai-sdk-v5/test';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { EventEmitterPubSub } from '../../../events/event-emitter';
import { Mastra } from '../../../mastra';
import { InMemoryStore } from '../../../storage';
import type { ChunkType } from '../../../stream/types';
import { WORKSPACE_TOOLS } from '../../../workspace/constants';
import { LocalSandbox } from '../../../workspace/sandbox/local-sandbox';
import { Workspace } from '../../../workspace/workspace';
import { Agent } from '../../agent';
import { DurableStepIds } from '../constants';
import { createDurableAgent } from '../create-durable-agent';
import { globalRunRegistry } from '../run-registry';

const usage = { inputTokens: 1, outputTokens: 1, totalTokens: 2 };
const pubsubs: EventEmitterPubSub[] = [];
const cleanup: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  for (const fn of cleanup.reverse()) await fn();
  cleanup.length = 0;
  globalRunRegistry.clear();
  await Promise.allSettled(pubsubs.splice(0).map(pubsub => pubsub.close()));
});

/**
 * Starts a real background command, then waits on it with a 1s bounded wait, which is what makes
 * the run park: the command outlives the wait.
 */
function createProcessWaitModel() {
  return new MockLanguageModelV2({
    doStream: async ({ prompt }) => {
      const toolTurns = prompt.filter(message => message.role === 'tool').length;
      const parts: LanguageModelV2StreamPart[] = [];
      if (toolTurns === 0) {
        parts.push({
          type: 'tool-call',
          toolCallId: 'call-start',
          toolName: WORKSPACE_TOOLS.SANDBOX.EXECUTE_COMMAND,
          input: JSON.stringify({ command: 'sleep 2; echo waited', background: true }),
        });
      } else if (toolTurns === 1) {
        const pid = String(JSON.stringify(prompt).match(/PID: (\d+)/)?.[1] ?? '');
        if (!pid) throw new Error('the model never saw a PID to wait on');
        parts.push({
          type: 'tool-call',
          toolCallId: 'call-wait',
          toolName: WORKSPACE_TOOLS.SANDBOX.GET_PROCESS_OUTPUT,
          input: JSON.stringify({ pid, waitSeconds: 1 }),
        });
      } else {
        parts.push(
          { type: 'text-start', id: 't' },
          { type: 'text-delta', id: 't', delta: 'done' },
          { type: 'text-end', id: 't' },
        );
      }
      parts.push({ type: 'finish', finishReason: toolTurns > 1 ? 'stop' : 'tool-calls', usage });
      return {
        stream: convertArrayToReadableStream<LanguageModelV2StreamPart>([
          { type: 'stream-start', warnings: [] },
          ...parts,
        ]),
        rawCall: { rawPrompt: null, rawSettings: {} },
      };
    },
  });
}

/** A durable agent over a real sandbox, with the opt-in wait configured. */
async function createHarness(storage: InMemoryStore, sandbox: LocalSandbox, workspace: Workspace) {
  const baseAgent = new Agent({
    id: 'process-waiter',
    name: 'process waiter',
    instructions: 'Run long commands in the background.',
    model: createProcessWaitModel() as any,
    workspace,
  });
  const pubsub = new EventEmitterPubSub();
  pubsubs.push(pubsub);
  const durable = createDurableAgent({ agent: baseAgent, pubsub });
  new Mastra({ agents: { 'process-waiter': durable }, storage, logger: false });
  return durable;
}

async function createWorkspace() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'process-wait-'));
  const sandbox = new LocalSandbox({ workingDirectory: dir, isolation: 'none' });
  const workspace = new Workspace({
    sandbox,
    tools: {
      [WORKSPACE_TOOLS.SANDBOX.EXECUTE_COMMAND]: { foregroundDetachMs: 60_000 },
      [WORKSPACE_TOOLS.SANDBOX.GET_PROCESS_OUTPUT]: { processWait: { mode: 'suspend' } },
    },
  });
  await workspace.init();
  cleanup.push(
    () => workspace.destroy(),
    () => fs.rm(dir, { recursive: true, force: true }),
  );
  return { sandbox, workspace };
}

/** Every chunk of a run, as text, so a tool result can be asserted on. */
async function drain(stream: { fullStream: AsyncIterable<ChunkType> }) {
  const chunks: string[] = [];
  for await (const chunk of stream.fullStream) chunks.push(JSON.stringify(chunk));
  return { chunks, text: chunks.join('\n') };
}

async function waitForSuspendedSnapshot(storage: InMemoryStore, runId: string) {
  const workflows = (await storage.getStore('workflows'))!;
  await vi.waitFor(
    async () => {
      const snapshot = await workflows.loadWorkflowSnapshot({
        workflowName: DurableStepIds.AGENTIC_LOOP,
        runId,
      });
      expect(snapshot?.status).toBe('suspended');
    },
    { timeout: 15_000 },
  );
}

/** Park a run on a real background process and hand back everything a resume needs. */
async function parkRun() {
  globalRunRegistry.clear();
  const storage = new InMemoryStore();
  const { sandbox, workspace } = await createWorkspace();
  const spawn = vi.spyOn(sandbox.processes!, 'spawn');
  const agent = await createHarness(storage, sandbox, workspace);

  let suspension: any;
  const started = await agent.stream('start the long command', {
    closeOnSuspend: true,
    onSuspended: data => {
      suspension = data;
    },
  });
  await drain(started);

  await vi.waitFor(() => expect(suspension).toBeDefined(), { timeout: 15_000 });
  await waitForSuspendedSnapshot(storage, started.runId);

  const wait = suspension?.suspendPayload as { kind?: string; pid?: unknown } | undefined;
  const pid = String(wait?.pid);
  expect(wait?.kind).toBe('sandbox-process-exit');
  expect(pid).toMatch(/^\d+$/);

  return { agent, storage, sandbox, workspace, runId: started.runId, pid, spawn, suspension };
}

describe('durable process waits (#33207)', () => {
  it.each(['warm', 'cold'] as const)(
    'parks the run on the process, resumes it on the real exit, and spawns it once (%s agent)',
    async mode => {
      const run = await parkRun();
      expect(run.spawn).toHaveBeenCalledTimes(1);

      // The parked process keeps running while the run is suspended.
      const parked = await run.sandbox.processes!.get(run.pid, { release: false });
      expect(parked).toBeDefined();

      // Let it finish on its own: the resume must observe this exit, not a reported one.
      await vi.waitFor(
        async () => {
          const handle = await run.sandbox.processes!.get(run.pid, { release: false });
          expect(handle?.exitCode).toBe(0);
        },
        { timeout: 15_000 },
      );

      const agent = mode === 'cold' ? await createHarness(run.storage, run.sandbox, run.workspace) : run.agent;
      if (mode === 'cold') globalRunRegistry.clear();

      const resumed = await agent.resumeStream(
        { kind: 'sandbox-process-exit', pid: run.pid },
        { runId: run.runId, toolCallId: 'call-wait' },
      );
      const { text } = await drain(resumed);

      expect(text).toContain('waited');
      expect(text).toContain('Exit code: 0');
      // One process for the whole run: parking and resuming never spawns another.
      expect(run.spawn).toHaveBeenCalledTimes(1);
    },
    30_000,
  );

  it('rejects a malformed resume without touching the run, then completes on a corrected one', async () => {
    const run = await parkRun();

    await expect(
      run.agent.resumeStream({ kind: 'not-a-process-wait', pid: run.pid }, { runId: run.runId }),
    ).rejects.toMatchObject({ id: 'AGENT_RESUME_INVALID_DATA' });

    // The run is still suspended and nothing was started again.
    await waitForSuspendedSnapshot(run.storage, run.runId);
    expect(run.spawn).toHaveBeenCalledTimes(1);

    await vi.waitFor(
      async () => {
        const handle = await run.sandbox.processes!.get(run.pid, { release: false });
        expect(handle?.exitCode).toBe(0);
      },
      { timeout: 15_000 },
    );

    const resumed = await run.agent.resumeStream(
      { kind: 'sandbox-process-exit', pid: run.pid },
      { runId: run.runId, toolCallId: 'call-wait' },
    );
    const { text } = await drain(resumed);

    expect(text).toContain('Exit code: 0');
    expect(run.spawn).toHaveBeenCalledTimes(1);
  }, 30_000);

  it('refuses a resume that names another process instead of reporting an exit for it', async () => {
    const run = await parkRun();

    const resumed = await run.agent.resumeStream(
      { kind: 'sandbox-process-exit', pid: String(Number(run.pid) + 1) },
      { runId: run.runId, toolCallId: 'call-wait' },
    );
    const { text } = await drain(resumed);

    expect(text).toContain('Refused to resume the wait for PID');
    // The real process is untouched and the run never started a second one.
    expect(run.spawn).toHaveBeenCalledTimes(1);
    expect(await run.sandbox.processes!.get(run.pid, { release: false })).toBeDefined();
  }, 30_000);
});
