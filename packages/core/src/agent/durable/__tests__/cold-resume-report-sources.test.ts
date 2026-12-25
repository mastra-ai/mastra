/**
 * COR-1727: a failure reported for a resumed durable run calls each report callback once. The resume's reader
 * calls a callback the run or the resume took from the call; the process reporting the failure calls the
 * `defaultOptions` one only when both took it from the defaults. A process that resumes a run it doesn't hold
 * rebuilds the run from storage, and its own preparation doesn't know where the run's options came from.
 */
import type { LanguageModelV2 } from '@ai-sdk/provider-v5';
import { MockLanguageModelV2, convertArrayToReadableStream } from '@internal/ai-sdk-v5/test';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { EventEmitterPubSub } from '../../../events/event-emitter';
import { Mastra } from '../../../mastra';
import { RequestContext } from '../../../request-context';
import { InMemoryStore } from '../../../storage';
import { createTool } from '../../../tools';
import { Agent } from '../../agent';
import { createDurableAgent } from '../create-durable-agent';
import { ExecutionFence, __resetExecutionFencesForTests } from '../execution-fence';
import { globalRunRegistry } from '../run-registry';

const model = () =>
  new MockLanguageModelV2({
    doStream: async () => ({
      stream: convertArrayToReadableStream([
        { type: 'stream-start' as const, warnings: [] },
        { type: 'tool-call' as const, toolCallId: 'call-1', toolName: 'archive', input: '{"item":"a"}' },
        {
          type: 'finish' as const,
          finishReason: 'tool-calls' as const,
          usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
        },
      ]),
      rawCall: { rawPrompt: null, rawSettings: {} },
    }),
  });

describe.each(['warm', 'cold'] as const)('a durable run resumed on a %s process', processKind => {
  const pubsub = new EventEmitterPubSub();

  afterEach(() => {
    vi.restoreAllMocks();
    globalRunRegistry.clear();
    __resetExecutionFencesForTests();
  });

  it.each([
    { started: 'its own onError', resumed: 'no onError', defaults: 1, own: 0 },
    { started: 'no onError', resumed: 'no onError', defaults: 1, own: 0 },
    { started: 'no onError', resumed: 'its own onError', defaults: 0, own: 1 },
  ])(
    'reports a failure before the resume runs once, for a run started with $started and resumed with $resumed',
    async ({ started: startedWith, resumed: resumedWith, defaults, own }) => {
      const storage = new InMemoryStore();
      const defaultOnError = vi.fn();
      const resumeOnError = vi.fn();
      const agent = new Agent({
        id: 'archiver',
        name: 'Archiver',
        instructions: 'You archive items.',
        model: model() as LanguageModelV2,
        tools: {
          archive: createTool({
            id: 'archive',
            description: 'Archive an item',
            inputSchema: z.object({ item: z.string() }),
            requireApproval: true,
            execute: async () => ({ ok: true }),
          }),
        },
        defaultOptions: { onError: defaultOnError },
      });
      const starter = createDurableAgent({ agent, pubsub });
      new Mastra({ agents: { archiver: starter }, logger: false, storage, pubsub });
      let suspended = false;
      const started = await starter.stream('Archive a', {
        ...(startedWith === 'its own onError' ? { onError: () => {} } : {}),
        onSuspended: () => {
          suspended = true;
        },
      });
      await vi.waitFor(() => expect(suspended).toBe(true));
      await ExecutionFence.getLocalActive(started.runId)?.whenSettled;

      let resumer = starter;
      if (processKind === 'cold') {
        // Another process, which holds nothing of the run, resumes it.
        globalRunRegistry.delete(started.runId);
        resumer = createDurableAgent({ agent, pubsub });
        new Mastra({ agents: { archiver: resumer }, logger: false, storage, pubsub });
      }
      vi.spyOn(resumer.getWorkflow(), 'createRun').mockRejectedValue(new Error('workflow unavailable'));

      const resumed = await resumer.resume(
        started.runId,
        { approved: true },
        resumedWith === 'its own onError' ? { onError: resumeOnError } : undefined,
      );
      for await (const _ of resumed.fullStream) {
        // drain
      }

      await vi.waitFor(() => expect(defaultOnError.mock.calls.length + resumeOnError.mock.calls.length).toBe(1));
      await new Promise(resolve => setTimeout(resolve, 50));
      expect(defaultOnError).toHaveBeenCalledTimes(defaults);
      expect(resumeOnError).toHaveBeenCalledTimes(own);
      const [event] = [...defaultOnError.mock.calls, ...resumeOnError.mock.calls][0]!;
      expect(event.error).toMatchObject({ message: expect.stringContaining('unavailable') });
    },
  );

  it("reports a failure before the resume runs to the onError the Agent's defaultOptions give the caller that resumed it", async () => {
    const storage = new InMemoryStore();
    const reported: unknown[] = [];
    const agent = new Agent({
      id: 'archiver',
      name: 'Archiver',
      instructions: 'You archive items.',
      model: model() as LanguageModelV2,
      tools: {
        archive: createTool({
          id: 'archive',
          description: 'Archive an item',
          inputSchema: z.object({ item: z.string() }),
          requireApproval: true,
          execute: async () => ({ ok: true }),
        }),
      },
      // A function builds new callbacks on every resolution.
      defaultOptions: ({ requestContext }) => ({ onError: () => void reported.push(requestContext.get('caller')) }),
    });
    const starter = createDurableAgent({ agent, pubsub });
    new Mastra({ agents: { archiver: starter }, logger: false, storage, pubsub });
    let suspended = false;
    const started = await starter.stream('Archive a', {
      requestContext: new RequestContext([['caller', 'starter']]),
      onSuspended: () => {
        suspended = true;
      },
    });
    await vi.waitFor(() => expect(suspended).toBe(true));
    await ExecutionFence.getLocalActive(started.runId)?.whenSettled;

    let resumer = starter;
    if (processKind === 'cold') {
      globalRunRegistry.delete(started.runId);
      resumer = createDurableAgent({ agent, pubsub });
      new Mastra({ agents: { archiver: resumer }, logger: false, storage, pubsub });
    }
    vi.spyOn(resumer.getWorkflow(), 'createRun').mockRejectedValue(new Error('workflow unavailable'));

    const resumed = await resumer.resume(
      started.runId,
      { approved: true },
      { requestContext: new RequestContext([['caller', 'resumer']]) },
    );
    for await (const _ of resumed.fullStream) {
      // drain
    }

    await vi.waitFor(() => expect(reported).toHaveLength(1));
    await new Promise(resolve => setTimeout(resolve, 50));
    expect(reported).toEqual(['resumer']);
  });
});
