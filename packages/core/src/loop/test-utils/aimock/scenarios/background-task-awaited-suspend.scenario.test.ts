import { expect, it } from 'vitest';
import { z } from 'zod';
import { MockMemory } from '../../../../memory/mock';
import { createTool } from '../../../../tools';
import {
  createSharedAgent,
  describeForAllEngines,
  isDurableEngineVariant,
  runLoopScenario,
  useLoopScenarioAimock,
} from '../aimock-scenario';

/**
 * An awaited background tool behaves like an inline tool call: the turn waits for its result.
 * When the tool asks for input with `suspend()`, the run must pause the way it does for an
 * inline tool (a `tool-call-suspended` chunk, resumable with `resumeStream`), instead of
 * waiting forever for a background task that is parked until someone answers it.
 *
 * Technical: the awaited branch blocked on `waitForCompletion()`, which only settles on
 * terminal task statuses, so a task parked as `suspended` hung the turn. (PLTFRM-3178)
 */

type Chunk = { type: string; payload?: any };

const ASK = { awaiting: 'analyst-approval', topic: 'solana' };

async function readUntil(stream: ReadableStream<unknown> | AsyncIterable<unknown>, stopAt: string) {
  const chunks: Chunk[] = [];
  if ('getReader' in stream) {
    // Durable streams stay open after a suspension: read up to the pause and release the reader.
    const reader = stream.getReader();
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        chunks.push(value as Chunk);
        if ((value as Chunk).type === stopAt) break;
      }
    } finally {
      reader.releaseLock();
    }
    return chunks;
  }
  for await (const chunk of stream) {
    chunks.push(chunk as Chunk);
    if ((chunk as Chunk).type === stopAt) break;
  }
  return chunks;
}

function withTimeout<T>(promise: Promise<T>, ms: number, what: string): Promise<T> {
  return Promise.race([
    promise,
    new Promise<T>((_, reject) => setTimeout(() => reject(new Error(`timed out after ${ms}ms: ${what}`)), ms)),
  ]);
}

describeForAllEngines(
  'AIMock scenario: awaited background tool that asks for input',
  engine => {
    const getMock = useLoopScenarioAimock();

    it('pauses the run for the answer, then hands the tool its answer and reports the real result (PLTFRM-3178)', async () => {
      const llm = getMock();
      const memory = new MockMemory();
      const thread = { threadId: `bg-awaited-suspend-${engine}`, resourceId: 'bg-awaited-suspend-user' };
      const calls: { resumeData: unknown; suspendPayload: unknown }[] = [];

      const research = createTool({
        id: 'research',
        description: 'Research a topic after analyst approval',
        inputSchema: z.object({ topic: z.string() }),
        outputSchema: z.object({ summary: z.string() }),
        suspendSchema: z.object({ awaiting: z.string(), topic: z.string() }),
        resumeSchema: z.object({ notes: z.string() }),
        background: { enabled: true },
        execute: async ({ topic }, options) => {
          const resumeData = options?.agent?.resumeData as { notes: string } | undefined;
          calls.push({ resumeData, suspendPayload: options?.agent?.suspendPayload });
          if (!resumeData) {
            return options?.agent?.suspend?.({ awaiting: 'analyst-approval', topic }) as any;
          }
          return { summary: `Research on "${topic}": ${resumeData.notes}` };
        },
      });

      const shared = await createSharedAgent(llm, {
        tools: { research },
        agentBackgroundTasks: { tools: { research: true } },
        backgroundTasks: { enabled: true },
        memory,
        engine,
      });

      llm.on(
        { endpoint: 'chat', hasToolResult: false },
        {
          toolCalls: [
            {
              id: 'call-research',
              name: 'research',
              arguments: { topic: 'solana', _background: { disposition: 'awaited' } },
            },
          ],
        },
      );
      llm.on({ endpoint: 'chat', hasToolResult: true }, { content: 'The analyst approved the research.' });

      const first = await runLoopScenario({
        engine,
        llm,
        prompt: 'Research solana',
        sharedAgent: shared,
        fixtures: () => {},
        memory,
        ...thread,
        manualStreamConsumption: true,
      });

      // The run pauses for the answer instead of waiting on the parked task.
      const firstChunks = await withTimeout(
        readUntil(first.output.fullStream as any, 'tool-call-suspended'),
        10_000,
        'the first turn never paused for the tool',
      );
      const pause = firstChunks.find(c => c.type === 'tool-call-suspended');
      expect(pause?.payload).toMatchObject({ toolCallId: 'call-research', toolName: 'research', suspendPayload: ASK });
      expect(firstChunks.some(c => c.type === 'tool-result')).toBe(false);
      expect(llm.getRequests()).toHaveLength(1);

      const resumed = await shared.agent.resumeStream(
        { notes: 'looks promising' },
        {
          runId: first.output.runId,
          toolCallId: 'call-research',
          memory: { thread: thread.threadId, resource: thread.resourceId },
        },
      );
      const resumedChunks = await withTimeout(
        readUntil(resumed.fullStream as any, isDurableEngineVariant(engine) ? 'finish' : '__end__'),
        10_000,
        'the resumed turn never finished',
      );

      // The tool ran once to ask and once with the answer, and knew which request it answered.
      expect(calls).toEqual([
        { resumeData: undefined, suspendPayload: undefined },
        { resumeData: { notes: 'looks promising' }, suspendPayload: ASK },
      ]);
      const results = resumedChunks.filter(c => c.type === 'tool-result' && c.payload?.toolCallId === 'call-research');
      expect(results).toHaveLength(1);
      expect(results[0]!.payload.result).toEqual({ summary: 'Research on "solana": looks promising' });

      // The model received the real result, not a placeholder.
      const requests = llm.getRequests();
      expect(requests).toHaveLength(2);
      const toolMessage = (requests[1]!.body as any).messages.find(
        (m: any) => m.role === 'tool' && m.tool_call_id === 'call-research',
      );
      expect(JSON.parse(toolMessage.content)).toEqual({ summary: 'Research on "solana": looks promising' });
      expect(
        resumedChunks
          .filter(c => c.type === 'text-delta')
          .map(c => c.payload.text)
          .join(''),
      ).toBe('The analyst approved the research.');
    }, 30_000);
  },
  // The shared Inngest Mastra is built without per-scenario `backgroundTasks` config.
  { skip: ['inngest'] },
);
