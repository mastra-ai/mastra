/**
 * A durable agent's process dies while a program is mid-way; a fresh process recovers the run, the
 * tool call reruns, and the program resumes from its last checkpoint instead of starting over.
 *
 * Uses core's restart harness, which builds each "process" in a fresh module graph over a copy of
 * the crashed process's storage, and recovers with `agent.recover(runId)`. The checkpoint cache is
 * the one channel the test shares between processes, as Redis would be.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod/v4';
// Core's restart harness is test code that @mastra/core does not export, so it is imported by path
// (from code-mode/psychoscript/src/__tests__/ to packages/core/src/agent/durable/__tests__/). It is
// the only real fresh-process recovery for both engines (`recover(runId)` in a new module graph over
// the crashed process's storage). If it moves or changes shape, this import or the scenario calls
// below break at test time; typecheck does not cover test files.
import {
  createGate,
  createRestartScenario,
  loadGraph,
} from '../../../../packages/core/src/agent/durable/__tests__/restart-harness';
import type { CoreGraph } from '../../../../packages/core/src/agent/durable/__tests__/restart-harness';
import { PsychoscriptCodeModeProcessor } from '../processor';
import { programModel, SharedTestCache, toolResultSentToModel } from '../test-utils';

const PROGRAM = `
  console.log('started');
  const a = await tools.step({ n: 1 });
  const b = await tools.step({ n: 2 });
  const r = await tools.lookup({});
  const c = await tools.block({});
  const d = await tools.step({ n: 3 });
  return [a.n, b.n, r, c, d.n];
`;

/** No time-based checkpoint during a test: only the ones a finished mutation triggers. */
const NO_INTERVAL = 3_600_000;

describe.each(['durable', 'evented'] as const)('restart recovery on the %s engine', kind => {
  let stop: (() => Promise<void>) | undefined;
  afterEach(async () => {
    await stop?.();
    stop = undefined;
  });

  it('does not rerun a finished mutation after the process dies, while a read-only call after it may rerun', async () => {
    const cache = new SharedTestCache();
    const gate = createGate();
    const steps: number[] = [];
    const lookupRuns: number[] = [];
    const blockRuns: number[] = [];
    const { model, calls } = programModel(PROGRAM);
    const runId = `restart-${kind}`;

    const scenario = createRestartScenario({
      kind,
      runId,
      build: ({ core, generation }) =>
        new core.Agent({
          id: 'restart-agent',
          name: 'restart-agent',
          instructions: 'Run the program.',
          model: model as any,
          tools: {
            step: core.createTool({
              id: 'step',
              description: 'A step with a side effect',
              inputSchema: z.object({ n: z.number() }),
              execute: async ({ n }: { n: number }) => {
                steps.push(n);
                return { n };
              },
            }),
            lookup: core.createTool({
              id: 'lookup',
              description: 'Reads something; changes nothing',
              inputSchema: z.object({}),
              mcp: { annotations: { readOnlyHint: true } },
              execute: async () => {
                lookupRuns.push(generation);
                // In the first process, finishes only once the checkpoint the second step triggered
                // is saved, so that checkpoint can't include this call.
                if (generation === 1) {
                  await vi.waitFor(
                    () => expect(cache.writes.filter(write => write.phase === 'running')).toHaveLength(2),
                    { timeout: 5_000 },
                  );
                }
                return 'looked';
              },
            }),
            block: core.createTool({
              id: 'block',
              description: 'Blocks in the first process, as if it died here',
              inputSchema: z.object({}),
              execute: async () => {
                blockRuns.push(generation);
                if (generation === 1) await gate.wait();
                return 'unblocked';
              },
            }),
          },
          inputProcessors: [
            new PsychoscriptCodeModeProcessor({
              checkpoints: { cache, intervalMs: NO_INTERVAL },
            }),
          ],
        }),
    });
    stop = async () => {
      gate.release();
      await scenario.stop();
    };

    const original = await scenario.start(({ agent }) => agent.stream('go', { runId }));
    await gate.reached;
    // One checkpoint per finished step, none for the read-only lookup, long before any interval.
    expect(cache.writes.filter(write => write.phase === 'running')).toHaveLength(2);

    // The process dies here, mid-`block`.
    const recovered = await scenario.restart(await original.checkpoint());

    expect(recovered.executionError).toBeUndefined();
    expect(recovered.streamErrors).toEqual([]);
    // The steps that finished ran once; the read-only lookup finished after the last checkpoint and
    // ran again, as did the call in flight.
    expect(steps).toEqual([1, 2, 3]);
    expect(lookupRuns).toEqual([1, 2]);
    expect(blockRuns).toEqual([1, 2]);
    // The model was not asked to write the program again.
    const programCalls = calls.filter(call => !call.prompt.some(message => message.role === 'tool'));
    expect(programCalls).toHaveLength(1);
    // The line logged before the crash comes back from the checkpoint; the resumed run doesn't log it again.
    expect(toolResultSentToModel(calls.at(-1), 'call-exec')).toMatchObject({
      value: { success: true, result: [1, 2, 'looked', 'unblocked', 3], logs: ['started'] },
    });
    expect(await cache.checkpoints()).toEqual([]);
  });

  it('checkpoints a program that mastra.shutdown() aborts, and a fresh process resumes it', async () => {
    const cache = new SharedTestCache();
    const steps: number[] = [];
    const waitRuns: number[] = [];
    let waiting!: () => void;
    const waitStarted = new Promise<void>(resolve => (waiting = resolve));
    const { model, calls } = programModel(`
      const a = await tools.step({ n: 1 });
      const b = await tools.waitForShutdown({});
      return [a.n, b];
    `);
    const runId = `shutdown-${kind}`;

    const scenario = createRestartScenario({
      kind,
      runId,
      build: ({ core, generation }) =>
        new core.Agent({
          id: 'shutdown-agent',
          name: 'shutdown-agent',
          instructions: 'Run the program.',
          model: model as any,
          tools: {
            step: core.createTool({
              id: 'step',
              description: 'A step that only reads',
              inputSchema: z.object({ n: z.number() }),
              mcp: { annotations: { readOnlyHint: true } },
              execute: async ({ n }: { n: number }) => {
                steps.push(n);
                return { n };
              },
            }),
            waitForShutdown: core.createTool({
              id: 'waitForShutdown',
              description: 'Runs until the process shuts down; returns in the next process',
              inputSchema: z.object({}),
              execute: async (_input: unknown, ctx: { abortSignal?: AbortSignal }) => {
                waitRuns.push(generation);
                if (generation > 1) return 'resumed';
                waiting();
                return new Promise((_resolve, reject) =>
                  ctx.abortSignal?.addEventListener('abort', () => reject(new Error('aborted'))),
                );
              },
            }),
          },
          // A read-only step and no interval: the checkpoint written on shutdown is the only one.
          inputProcessors: [
            new PsychoscriptCodeModeProcessor({
              checkpoints: { cache, intervalMs: NO_INTERVAL },
            }),
          ],
        }),
    });
    stop = () => scenario.stop();

    const original = await scenario.start(({ agent }) => agent.stream('go', { runId }));
    await waitStarted;
    expect(await cache.checkpoints()).toEqual([]);
    await original.graph.mastra.shutdown({ drainTimeout: 50 });

    // `shutdown()` doesn't wait for the aborted program's checkpoint; with `isolation: 'worker'` the
    // worker answers a message later.
    await vi.waitFor(async () => {
      const [kept] = await cache.checkpoints();
      expect(kept?.record.phase).toBe('running');
    });

    // What the shut-down process left in storage is what the next process recovers from.
    const recovered = await scenario.restart(await original.checkpoint());

    expect(recovered.executionError).toBeUndefined();
    expect(steps).toEqual([1]);
    expect(waitRuns).toEqual([1, 2]);
    expect(toolResultSentToModel(calls.at(-1), 'call-exec')).toMatchObject({
      value: { success: true, result: [1, 'resumed'] },
    });
  });
});

describe('a function-form requireToolApproval on the durable engine', () => {
  const graphs: Array<{ core: CoreGraph; mastra: any }> = [];
  afterEach(async () => {
    for (const { core, mastra } of graphs.splice(0)) {
      await mastra.stopWorkers?.();
      core.resetExecutionFences();
      core.globalRunRegistry.clear();
    }
  });

  it('still gates the next nested call after a fresh process resumes the program', async () => {
    const cache = new SharedTestCache();
    const ran: string[] = [];
    const { model } = programModel(`
      const a = await tools.firstWrite({});
      const b = await tools.secondWrite({});
      return [a, b];
    `);
    const memory = { thread: 'thread-policy-restart', resource: 'user-1' };
    let storage: any;

    /** One process: its own module graph (so its own run registry), over the shared storage and cache. */
    const startProcess = async () => {
      const core = await loadGraph();
      // Loaded into the same graph, so the processor reads this process's run registry.
      const { PsychoscriptCodeModeProcessor: Processor } = await import('../processor');
      storage ??= new core.InMemoryStore();
      const write = (id: string) =>
        core.createTool({
          id,
          description: `Writes ${id}`,
          inputSchema: z.object({}),
          execute: async () => {
            ran.push(id);
            return id;
          },
        });
      const agent = core.createDurableAgent({
        agent: new core.Agent({
          id: 'policy-agent',
          name: 'policy-agent',
          instructions: 'Run the program.',
          model: model as any,
          tools: { firstWrite: write('firstWrite'), secondWrite: write('secondWrite') },
          memory: new core.MockMemory({ storage }),
          inputProcessors: [new Processor({ checkpoints: { cache } })],
          // A durable run takes a function policy only from the Agent's defaultOptions.
          defaultOptions: { requireToolApproval: ({ toolName }: { toolName: string }) => toolName.endsWith('Write') },
        }),
      });
      const mastra = new core.Mastra({ agents: { 'policy-agent': agent }, storage, cache, logger: false });
      graphs.push({ core, mastra });
      return { agent, mastra };
    };
    const readUntil = async (stream: { fullStream: AsyncIterable<any> }, stop: (chunk: any) => boolean) => {
      const chunks: any[] = [];
      for await (const chunk of stream.fullStream) {
        chunks.push(chunk);
        if (stop(chunk)) break;
      }
      return chunks;
    };
    const settled = (chunk: any) => chunk.type === 'tool-call-approval' || chunk.type === 'finish';

    const first = await startProcess();
    const stream = await first.agent.stream('go', { memory });
    const asked = await readUntil(stream, settled);
    expect(asked.find(c => c.type === 'tool-call-approval')?.payload).toMatchObject({ toolName: 'firstWrite' });
    await first.mastra.shutdown({ drainTimeout: 50 });

    // Another process takes the approval, with its own module graph and run registry.
    const second = await startProcess();
    const resumed = await readUntil(
      await second.agent.approveToolCall({ runId: stream.runId, toolCallId: 'call-exec', memory }),
      settled,
    );

    expect(ran).toEqual(['firstWrite']);
    expect(resumed.find(c => c.type === 'tool-call-approval')?.payload).toMatchObject({ toolName: 'secondWrite' });
  });
});
