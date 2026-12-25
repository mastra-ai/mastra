/**
 * COR-1727: a process that runs an evented run's steps without having started it resolves the options
 * the run takes from the Agent's `defaultOptions` itself. Once the run is resumed by another caller, it
 * resolves them again for that caller's request context instead of keeping the earlier caller's.
 *
 * Two Mastra instances share one storage, one pubsub and one run log. A starts and resumes the run; to
 * hand the steps after one of its steps to B, A stops its workers while that step runs.
 */
import type { LanguageModelV2StreamPart } from '@ai-sdk/provider-v5';
import { MockLanguageModelV2, convertArrayToReadableStream } from '@internal/ai-sdk-v5/test';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { InMemoryServerCache } from '../../../cache';
import { EventEmitterPubSub } from '../../../events/event-emitter';
import { Mastra } from '../../../mastra';
import { RequestContext } from '../../../request-context';
import { InMemoryStore } from '../../../storage';
import type { ChunkType } from '../../../stream/types';
import { createTool } from '../../../tools';
import { Agent } from '../../agent';
import { DurableStepIds } from '../constants';

const usage = { inputTokens: 1, outputTokens: 1, totalTokens: 2 };

type Gate = ReturnType<typeof gate>;

/** Holds a step open: the step calls `enter` and waits for `hold`, which `release` resolves. */
function gate() {
  let enter!: () => void;
  let release!: () => void;
  const entered = new Promise<void>(resolve => (enter = resolve));
  const hold = new Promise<void>(resolve => (release = resolve));
  return { enter, entered, hold, release };
}

/** Calls `pause`, then `act`, one per model step, then answers. The first step waits at `first`. */
function model(first: Gate) {
  let call = 0;
  return new MockLanguageModelV2({
    doStream: async ({ prompt }) => {
      if (++call === 1) {
        first.enter();
        await first.hold;
      }
      const answered = prompt.flatMap(message => (message.role === 'tool' ? message.content : [])).length;
      const toolName = ['pause', 'act'][answered];
      const parts: LanguageModelV2StreamPart[] = toolName
        ? [
            { type: 'tool-call', toolCallId: `call-${answered + 1}`, toolName, input: '{}' },
            { type: 'finish', finishReason: 'tool-calls', usage },
          ]
        : [
            { type: 'text-start', id: 't' },
            { type: 'text-delta', id: 't', delta: 'done' },
            { type: 'text-end', id: 't' },
            { type: 'finish', finishReason: 'stop', usage },
          ];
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

// The server's auth middleware sets the signed-in user's roles. A resumed run acts as the caller that
// resumed it, so they come from that caller, not from the caller that started the run.
const caller = (roles?: string[]) =>
  new RequestContext<unknown>([['tenant', 'acme'], ...(roles ? [['mastra__userRoles', roles] as const] : [])]);

async function approvalsIn(stream: { fullStream: AsyncIterable<ChunkType> }) {
  const approvals: string[] = [];
  for await (const chunk of stream.fullStream) {
    if (chunk.type === 'tool-call-approval') approvals.push(chunk.payload.toolName);
  }
  return approvals;
}

describe('an evented run resumed by another caller, on a process that did not start it', () => {
  const cleanup: Array<() => Promise<unknown>> = [];
  afterEach(async () => {
    for (const fn of cleanup.splice(0).reverse()) await fn();
    vi.restoreAllMocks();
  });

  it("asks for the approvals the Agent's defaultOptions give the caller that resumed it", async () => {
    const storage = new InMemoryStore();
    const pubsub = new EventEmitterPubSub();
    // Processes that run one evented run's steps share its run log, as Mastra requires of them.
    const cache = new InMemoryServerCache();
    const ran: string[] = [];
    const firstStep = gate();
    const resumedStep = gate();
    const llm = model(firstStep);
    const instance = (host: string) => {
      const agent = new Agent({
        id: 'guarded',
        name: 'Guarded',
        instructions: 'Use your tools.',
        model: llm,
        tools: {
          pause: createTool({
            id: 'pause',
            description: 'Waits for the user',
            inputSchema: z.object({}),
            resumeSchema: z.object({ go: z.boolean() }),
            execute: async (_input, context) => {
              ran.push(`pause@${host}`);
              if (!context?.agent?.resumeData) return context?.agent?.suspend?.({ waiting: true });
              resumedStep.enter();
              await resumedStep.hold;
              return { resumed: true };
            },
          }),
          act: createTool({
            id: 'act',
            description: 'Acts for the user',
            inputSchema: z.object({}),
            execute: async () => {
              ran.push(`act@${host}`);
              return { ok: true };
            },
          }),
        },
        // A guest approves `act`.
        defaultOptions: ({ requestContext }) => ({
          requireToolApproval: ({ toolName }) =>
            toolName === 'act' &&
            ((requestContext.get('mastra__userRoles') as string[] | undefined) ?? []).includes('guest'),
        }),
        durable: { executionEngine: 'evented' },
      });
      const mastra = new Mastra({ agents: { guarded: agent }, storage, pubsub, cache, logger: false });
      cleanup.push(() => mastra.shutdown());
      return mastra;
    };
    const a = instance('A');
    await a.startWorkers();
    await instance('B').startWorkers();
    const agent = a.getAgent('guarded');
    // A stops consuming workflow events before the held step publishes the next one.
    const handOff = async (step: Gate) => {
      await step.entered;
      const unsubscribe = vi.spyOn(pubsub, 'unsubscribe');
      const stopped = a.stopWorkers({ drainTimeout: 10_000 });
      await vi.waitFor(() => expect(unsubscribe.mock.calls.some(([topic]) => topic === 'workflows')).toBe(true));
      step.release();
      await stopped;
      unsubscribe.mockRestore();
    };

    const started = await agent.stream('go', { requestContext: caller(), closeOnSuspend: true });
    const [startApprovals] = await Promise.all([approvalsIn(started), handOff(firstStep)]);
    const workflows = (await storage.getStore('workflows'))!;
    await vi.waitFor(async () => {
      const snapshot = await workflows.loadWorkflowSnapshot({
        workflowName: DurableStepIds.AGENTIC_LOOP,
        runId: started.runId,
      });
      expect(snapshot?.status).toBe('suspended');
    });

    const resumed = await agent.resumeStream(
      { go: true },
      { runId: started.runId, requestContext: caller(['guest']), closeOnSuspend: true },
    );
    const [resumeApprovals] = await Promise.all([approvalsIn(resumed), handOff(resumedStep)]);

    expect(startApprovals).toEqual([]);
    expect(resumeApprovals).toEqual(['act']);
    expect(ran).toEqual(['pause@B', 'pause@A']);
  });
});
