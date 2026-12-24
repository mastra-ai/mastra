/**
 * Regression test for #30743 — deleting a session whose durable run is parked
 * on a tool `suspend()` ended the run in storage but left its in-memory run
 * state registered, which kept the run's RequestContext (and through it the
 * deleted Session) alive.
 */
import { describe, expect, it, vi } from 'vitest';
import z from 'zod';
import { Agent } from '../../agent';
import { createDurableAgent } from '../../agent/durable';
import { globalRunRegistry } from '../../agent/durable/run-registry';
import { agentThreadStreamRuntime } from '../../agent/thread-stream-runtime';
import { InMemoryServerCache } from '../../cache';
import { EventEmitterPubSub } from '../../events';
import { Mastra } from '../../mastra';
import { MockMemory } from '../../memory/mock';
import { InMemoryStore } from '../../storage';
import { MastraLanguageModelV2Mock } from '../../test-utils/llm-mock';
import { createTool } from '../../tools';
import { AgentController } from '../agent-controller';
import { createMockWorkspace } from '../test-utils';
import type { AgentControllerEvent } from '../types';

vi.setConfig({ testTimeout: 30_000 });

function toolCallStream(toolCallId: string) {
  return new ReadableStream({
    start(controller) {
      controller.enqueue({ type: 'stream-start', warnings: [] });
      controller.enqueue({ type: 'response-metadata', id: 'id-0', modelId: 'mock', timestamp: new Date(0) });
      controller.enqueue({
        type: 'tool-call',
        toolCallId,
        toolName: 'askQuestion',
        input: '{"question":"Which one?"}',
        providerExecuted: false,
      });
      controller.enqueue({
        type: 'finish',
        finishReason: 'tool-calls',
        usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
      });
      controller.close();
    },
  });
}

describe('AgentController.deleteSession with a parked durable run (#30743)', () => {
  it.each([
    ['parked on its first suspension', false],
    ['parked again after an answered suspension', true],
  ])('releases the run state that holds the deleted session when %s', async (_label, answerFirst) => {
    const askQuestion = createTool({
      id: 'ask-question',
      description: 'Ask the user a question.',
      inputSchema: z.object({ question: z.string() }),
      execute: async (_input: { question: string }, context?: any) => {
        if (context?.agent?.resumeData) return { answer: context.agent.resumeData };
        const suspend = context?.suspend ?? context?.agent?.suspend;
        await suspend({ question: 'Which one?' });
        return { answer: 'unused' };
      },
    });

    let modelCalls = 0;
    const storage = new InMemoryStore();
    const baseAgent = new Agent({
      id: 'parked-agent',
      name: 'parked agent',
      instructions: 'Ask questions.',
      memory: new MockMemory({ storage }),
      model: new MastraLanguageModelV2Mock({
        doStream: async () => ({ stream: toolCallStream(`call-${++modelCalls}`) }),
      }),
      tools: { askQuestion },
    });
    const cache = new InMemoryServerCache();
    const pubsub = new EventEmitterPubSub();
    const durable = createDurableAgent({ agent: baseAgent, cache, pubsub });
    const mastra = new Mastra({ agents: { 'parked-agent': durable as any }, logger: false, storage, cache, pubsub });
    const agent = mastra.getAgent('parked-agent') as any;

    const controller = new AgentController({
      agent,
      pubsub,
      workspace: createMockWorkspace(),
      id: 'parked-controller',
      storage,
      initialState: { yolo: true } as any,
      modes: [{ id: 'default', name: 'Default', default: true, agent }],
    });
    await controller.init();

    let session: any = await controller.createSession({ id: 'parked-session', ownerId: 'owner-1' });
    await session.thread.create();
    const suspensions: Array<Extract<AgentControllerEvent, { type: 'tool_suspended' }>> = [];
    session.subscribe((event: AgentControllerEvent) => {
      if (event.type === 'tool_suspended') suspensions.push(event);
    });
    void session.sendMessage({ content: 'Pick one for me' }).catch(() => {});
    await vi.waitFor(() => expect(suspensions).toHaveLength(1));
    if (answerFirst) {
      // The answer resumes the run, which asks again and parks under the resume's stream.
      void session.respondToToolSuspension({ toolCallId: suspensions[0]!.toolCallId, resumeData: 'first' });
      await vi.waitFor(() => expect(suspensions).toHaveLength(2));
      expect(suspensions[1]!.runId).toBe(suspensions[0]!.runId);
    }
    const { runId } = suspensions.at(-1)!;
    expect(runId).toBeTruthy();
    expect(agent.runRegistry.has(runId)).toBe(true);
    expect(globalRunRegistry.has(runId!)).toBe(true);
    expect(agentThreadStreamRuntime.hasThreadRun(runId!, agent.getPubSub())).toBe(true);

    let collected = false;
    const finalizer = new FinalizationRegistry(() => (collected = true));
    finalizer.register(session, 'session');
    await controller.deleteSession({ sessionId: 'parked-session' });
    session = undefined;

    await vi.waitFor(() => {
      expect(agent.runRegistry.has(runId)).toBe(false);
      expect(globalRunRegistry.has(runId!)).toBe(false);
      expect(agentThreadStreamRuntime.hasThreadRun(runId!, agent.getPubSub())).toBe(false);
    });

    // Run with --expose-gc to also check the deleted session itself is collected.
    const gc = (globalThis as { gc?: () => void }).gc;
    if (gc) {
      for (let i = 0; i < 40 && !collected; i++) {
        await new Promise(resolve => setTimeout(resolve, 50));
        gc();
      }
      expect(collected).toBe(true);
    }
  });
});
