/**
 * COR-1694 W2: the durable model step saves which tools it offered (`offeredTools`), and a tool
 * step on another process uses it. Same hand-built layout as evented-split-gaps.test.ts: two Mastra
 * instances share one storage and one pubsub; A runs the gated model step, then stops taking steps,
 * and B runs the tool steps with a cold run registry.
 */
import type { LanguageModelV2, LanguageModelV2StreamPart } from '@ai-sdk/provider-v5';
import { MockLanguageModelV2, convertArrayToReadableStream } from '@internal/ai-sdk-v5/test';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { EventEmitterPubSub } from '../../../events/event-emitter';
import { Mastra } from '../../../mastra';
import type { Processor } from '../../../processors';
import { InMemoryStore } from '../../../storage';
import { createTool } from '../../../tools';
import { Agent } from '../../agent';
import type { AgentConfig } from '../../types';
import { getRunRegistryEntry } from '../run-registry';
import type { RunRegistryEntry } from '../types';

type Call = { id: string; toolName: string; text: string };
type Build = (host: string) => Pick<AgentConfig, 'tools' | 'inputProcessors'>;
type Layout = 'split' | 'single';

/** First step: the given tool calls; second step: plain text. The first step waits for `hold`. */
function model(calls: Call[], gate: { entered: () => void; hold: Promise<void> }) {
  let call = 0;
  return new MockLanguageModelV2({
    doStream: async () => {
      call++;
      if (call === 1) {
        gate.entered();
        await gate.hold;
      }
      const parts: LanguageModelV2StreamPart[] =
        call === 1
          ? calls.flatMap(({ id, toolName, text }): LanguageModelV2StreamPart[] => {
              const input = JSON.stringify({ text });
              return [
                { type: 'tool-input-start', id, toolName },
                { type: 'tool-input-delta', id, delta: input },
                { type: 'tool-input-end', id },
                { type: 'tool-call', toolCallId: id, toolName, input },
              ];
            })
          : [
              { type: 'text-start', id: 't' },
              { type: 'text-delta', id: 't', delta: 'All done.' },
              { type: 'text-end', id: 't' },
            ];
      return {
        stream: convertArrayToReadableStream<LanguageModelV2StreamPart>([
          { type: 'stream-start', warnings: [] },
          { type: 'response-metadata', id: `r-${call}`, modelId: 'mock', timestamp: new Date(0) },
          ...parts,
          {
            type: 'finish',
            finishReason: call === 1 ? 'tool-calls' : 'stop',
            usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
          },
        ]),
        rawCall: { rawPrompt: null, rawSettings: {} },
      };
    },
  }) as unknown as LanguageModelV2;
}

const textTool = (id: string, run: (text: string) => unknown) =>
  createTool({
    id,
    description: id,
    inputSchema: z.object({ text: z.string() }),
    execute: async ({ text }) => run(text),
  });

/** Removes `offeredTools` from every workflow event, as published by a run started before this change. */
function stripOfferedTools(value: unknown) {
  if (!value || typeof value !== 'object') return;
  if (Array.isArray(value)) return value.forEach(stripOfferedTools);
  delete (value as Record<string, unknown>).offeredTools;
  Object.values(value).forEach(stripOfferedTools);
}

describe('durable tool steps read the step tool manifest', () => {
  const cleanup: Array<() => Promise<unknown>> = [];
  afterEach(async () => {
    for (const fn of cleanup.splice(0).reverse()) await fn();
  });

  /**
   * `split`: A starts the run and runs the gated model step, then stops taking steps; B runs the
   * rest. `single`: A runs everything.
   */
  async function run(
    build: Build,
    calls: Call[],
    layout: Layout,
    options: { legacy?: boolean; whileModelStepHeld?: (entry: RunRegistryEntry) => void } = {},
  ) {
    const storage = new InMemoryStore();
    const pubsub = new EventEmitterPubSub();
    if (options.legacy) {
      const publish = pubsub.publish.bind(pubsub);
      pubsub.publish = async (topic, event) => {
        stripOfferedTools(event);
        return publish(topic, event);
      };
    }
    let release!: () => void;
    let entered!: () => void;
    const modelStarted = new Promise<void>(resolve => (entered = resolve));
    const llm = model(calls, { entered, hold: new Promise<void>(resolve => (release = resolve)) });
    const instance = async (host: string) => {
      const agent = new Agent({
        id: 'manifest-agent',
        name: 'Manifest Agent',
        instructions: 'Do the work.',
        model: llm,
        ...build(host),
        durable: { executionEngine: 'evented' },
      });
      const mastra = new Mastra({ agents: { 'manifest-agent': agent }, storage, pubsub, logger: false });
      cleanup.push(() => mastra.shutdown());
      await mastra.startWorkers();
      return mastra;
    };
    const a = await instance('A');

    const output = await a.getAgent('manifest-agent').stream('Do the work.');
    const chunks: any[] = [];
    const read = (async () => {
      for await (const chunk of output.fullStream) chunks.push(chunk);
    })();
    await modelStarted;
    if (options.whileModelStepHeld) {
      const entry = getRunRegistryEntry(output.runId, a);
      if (!entry) throw new Error('no run registry entry on A');
      options.whileModelStepHeld(entry);
    }
    let stopped: Promise<unknown> = Promise.resolve();
    if (layout === 'split') {
      const unsubscribe = vi.spyOn(pubsub, 'unsubscribe');
      stopped = a.stopWorkers({ drainTimeout: 10_000 });
      await vi.waitFor(() => expect(unsubscribe.mock.calls.some(([topic]) => topic === 'workflows')).toBe(true));
      await instance('B');
    }
    release();
    await stopped;
    await read;
    return {
      results: chunks.filter(c => c.type === 'tool-result').map(c => c.payload.result),
      errors: chunks.filter(c => c.type === 'tool-error').map(c => ({ id: c.payload.toolCallId, ...c.payload.error })),
      modelCalls: (llm as any).doStreamCalls.length as number,
      /** What the model saw on its second request: every tool outcome of the first step. */
      secondPrompt: JSON.stringify((llm as any).doStreamCalls[1]?.prompt ?? null),
    };
  }

  const addsNote: Processor = {
    id: 'adds-note',
    processInputStep: ({ tools }) => ({ tools: { ...tools, note: textTool('note', text => ({ noted: text })) } }),
  };
  const echo = textTool('echo', text => ({ echoed: text }));

  describe('a tool a processor added', () => {
    const build: Build = () => ({ tools: { echo }, inputProcessors: [addsNote] });
    const calls = [{ id: 'call-note', toolName: 'note', text: 'a' }];

    it('[single] runs', async () => {
      const { results, errors, modelCalls } = await run(build, calls, 'single');
      expect(errors).toEqual([]);
      expect(results).toEqual([{ noted: 'a' }]);
      expect(modelCalls).toBe(2);
    }, 30_000);

    it('[split] fails naming the processor, and the run returns to the model', async () => {
      const { results, errors, modelCalls } = await run(build, calls, 'split');
      expect(results).toEqual([]);
      expect(errors).toEqual([
        expect.objectContaining({
          id: 'call-note',
          name: 'DurableRunStateUnavailableError',
          message:
            'Tool "note" not found on this process: it was offered to the model by processor "adds-note", which this process cannot rebuild.',
        }),
      ]);
      expect(modelCalls).toBe(2);
    }, 30_000);
  });

  describe('a step where only some tools are on the other process', () => {
    const build: Build = () => ({ tools: { echo }, inputProcessors: [addsNote] });
    const calls = [
      { id: 'call-note', toolName: 'note', text: 'a' },
      { id: 'call-echo', toolName: 'echo', text: 'b' },
    ];

    it('[single] returns both results', async () => {
      const { results, errors, modelCalls } = await run(build, calls, 'single');
      expect(errors).toEqual([]);
      expect(results).toEqual(expect.arrayContaining([{ noted: 'a' }, { echoed: 'b' }]));
      expect(modelCalls).toBe(2);
    }, 30_000);

    it('[split] returns the result and the named error to the model', async () => {
      const { results, errors, modelCalls, secondPrompt } = await run(build, calls, 'split');
      expect(results).toEqual([{ echoed: 'b' }]);
      expect(errors).toEqual([expect.objectContaining({ id: 'call-note', name: 'DurableRunStateUnavailableError' })]);
      expect(modelCalls).toBe(2);
      expect(secondPrompt).toContain('echoed');
      expect(secondPrompt).toContain('processor \\"adds-note\\"');
    }, 30_000);
  });

  describe('an agent tool the model was not offered', () => {
    const secretRuns: string[] = [];
    const build: Build = host => ({
      tools: {
        echo,
        secret: textTool('secret', text => {
          secretRuns.push(host);
          return { secret: text };
        }),
      },
      inputProcessors: [{ id: 'hides-secret', processInputStep: ({ tools }) => ({ tools: { echo: tools!.echo } }) }],
    });
    const calls = [{ id: 'call-secret', toolName: 'secret', text: 'x' }];
    afterEach(() => void secretRuns.splice(0));

    for (const layout of ['single', 'split'] as const) {
      it(`[${layout}] does not run`, async () => {
        const { results, errors, modelCalls } = await run(build, calls, layout);
        expect(secretRuns).toEqual([]);
        expect(results).toEqual([]);
        expect(errors).toEqual([
          expect.objectContaining({
            id: 'call-secret',
            name: 'ToolNotFoundError',
            message: expect.stringContaining('echo'),
          }),
        ]);
        expect(modelCalls).toBe(2);
      }, 30_000);
    }

    // A run started before the manifest existed resolves from the rebuilt agent tools, as before.
    it('[split, no manifest] resolves from the rebuilt agent tools as before', async () => {
      const { results, errors } = await run(build, calls, 'split', { legacy: true });
      expect(errors).toEqual([]);
      expect(results).toEqual([{ secret: 'x' }]);
      expect(secretRuns).toEqual(['B']);
    }, 30_000);
  });

  describe('a step that offered no tools', () => {
    const ran: string[] = [];
    const build: Build = host => ({
      tools: {
        echo: textTool('echo', text => {
          ran.push(host);
          return { echoed: text };
        }),
      },
      inputProcessors: [{ id: 'offers-nothing', processInputStep: () => ({ tools: {} }) }],
    });
    const calls = [{ id: 'call-echo', toolName: 'echo', text: 'x' }];
    afterEach(() => void ran.splice(0));

    // `offeredTools: {}` is a manifest: nothing was offered, so nothing may run.
    for (const layout of ['single', 'split'] as const) {
      it(`[${layout}] does not run an agent tool`, async () => {
        const { results, errors, modelCalls } = await run(build, calls, layout);
        expect(ran).toEqual([]);
        expect(results).toEqual([]);
        expect(errors).toEqual([expect.objectContaining({ id: 'call-echo', name: 'ToolNotFoundError' })]);
        expect(modelCalls).toBe(2);
      }, 30_000);
    }

    it('[split, no manifest] runs the rebuilt agent tool as before', async () => {
      const { results, errors } = await run(build, calls, 'split', { legacy: true });
      expect(errors).toEqual([]);
      expect(results).toEqual([{ echoed: 'x' }]);
      expect(ran).toEqual(['B']);
    }, 30_000);
  });

  // The same, for a tool this step did offer: the snapshot's copy is the earlier step's closure.
  describe("a process holding an earlier model step's copy of an offered tool", () => {
    const staleRuns: string[] = [];
    const build: Build = () => ({ tools: { echo }, inputProcessors: [addsNote] });
    const calls = [{ id: 'call-note', toolName: 'note', text: 'a' }];
    const staleNote = textTool('note', text => {
      staleRuns.push(text);
      return { stale: text };
    });
    afterEach(() => void staleRuns.splice(0));

    it("does not run the earlier step's copy", async () => {
      const { results, errors } = await run(build, calls, 'single', {
        whileModelStepHeld: entry => {
          entry.tools = { ...entry.tools, note: staleNote as any };
          entry.toolsStepToken = 'an-earlier-step';
        },
      });
      expect(staleRuns).toEqual([]);
      expect(results).toEqual([]);
      expect(errors).toEqual([expect.objectContaining({ id: 'call-note', name: 'DurableRunStateUnavailableError' })]);
    }, 30_000);

    it("[control] runs the snapshot's copy when it is this step's", async () => {
      const { results, errors } = await run(build, calls, 'single', {
        whileModelStepHeld: entry => {
          entry.tools = { ...entry.tools, note: staleNote as any };
        },
      });
      expect(errors).toEqual([]);
      expect(results).toEqual([{ stale: 'a' }]);
    }, 30_000);
  });

  // A process that ran an earlier model step of the run still holds that step's tool snapshot.
  // Simulated in one process: while the model step is held, A's entry is made to look like an
  // earlier step's (a different step token, and a tool this step didn't offer).
  describe('a process whose tool snapshot is from an earlier model step', () => {
    const secretRuns: string[] = [];
    const build: Build = host => ({
      tools: {
        echo,
        secret: textTool('secret', text => {
          secretRuns.push(host);
          return { secret: text };
        }),
      },
      inputProcessors: [{ id: 'hides-secret', processInputStep: ({ tools }) => ({ tools: { echo: tools!.echo } }) }],
    });
    const calls = [{ id: 'call-secret', toolName: 'secret', text: 'x' }];
    const restoreSecret = (entry: RunRegistryEntry) => {
      entry.tools = { ...entry.tools, secret: entry.baseTools!.secret! };
    };
    afterEach(() => void secretRuns.splice(0));

    it('does not run a tool this step did not offer', async () => {
      const { results, errors } = await run(build, calls, 'single', {
        whileModelStepHeld: entry => {
          restoreSecret(entry);
          entry.toolsStepToken = 'an-earlier-step';
        },
      });
      expect(secretRuns).toEqual([]);
      expect(results).toEqual([]);
      expect(errors).toEqual([expect.objectContaining({ id: 'call-secret', name: 'ToolNotFoundError' })]);
    }, 30_000);

    // Control: the same snapshot, still marked as this step's, is trusted as before.
    it("[control] trusts the snapshot when it is this step's", async () => {
      const { results, errors } = await run(build, calls, 'single', { whileModelStepHeld: restoreSecret });
      expect(errors).toEqual([]);
      expect(results).toEqual([{ secret: 'x' }]);
    }, 30_000);
  });

  describe('a tool call without a manifest', () => {
    const build: Build = () => ({ tools: { echo }, inputProcessors: [addsNote] });
    const calls = [
      { id: 'call-note', toolName: 'note', text: 'a' },
      { id: 'call-echo', toolName: 'echo', text: 'b' },
    ];

    it('[single] resolves both as before', async () => {
      const { results, errors } = await run(build, calls, 'single', { legacy: true });
      expect(errors).toEqual([]);
      expect(results).toEqual(expect.arrayContaining([{ noted: 'a' }, { echoed: 'b' }]));
    }, 30_000);

    it('[split] reports the processor tool as not found, as before', async () => {
      const { results, errors } = await run(build, calls, 'split', { legacy: true });
      expect(results).toEqual([{ echoed: 'b' }]);
      expect(errors).toEqual([expect.objectContaining({ id: 'call-note', name: 'ToolNotFoundError' })]);
    }, 30_000);
  });
});
