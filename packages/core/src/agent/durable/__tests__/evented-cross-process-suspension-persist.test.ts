/**
 * Evented agent: a tool-call step that runs in a different process from the
 * LLM step must still persist the assistant message carrying the tool call,
 * with its `suspendedTools` / `pendingToolApprovals` metadata, when the tool
 * suspends or awaits approval (#30123).
 *
 * With a step-guarded store and a shared PubSub, each evented step is
 * delivered to whichever process's worker claims it. The tool-call step's
 * process then either has no run registry entry (a fresh worker) or holds a
 * message list from earlier in the run that lacks the assistant message the
 * LLM step produced in another process. The process boundary is simulated by
 * rewriting the registry entry when the tool step's `workflow.step.run` event
 * is published; everything else runs the real evented loop.
 */
import { MockLanguageModelV2, convertArrayToReadableStream } from '@internal/ai-sdk-v5/test';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { EventEmitterPubSub } from '../../../events/event-emitter';
import type { Event } from '../../../events/types';
import { Mastra } from '../../../mastra';
import { MockMemory } from '../../../memory/mock';
import { InMemoryStore } from '../../../storage/mock';
import { createTool } from '../../../tools';
import { TOOL_STEP_PATH } from '../../../workflows/evented/test-utils/redelivery-driver';
import { Agent } from '../../agent';
import { MessageList } from '../../message-list';
import { DurableStepIds } from '../constants';
import { createEventedAgent } from '../create-evented-agent';
import { clearResumeInFlight, globalRunRegistry } from '../run-registry';

// 'starting-process-tools': each tool call runs in the starting process with the list
// its LLM step built, which goes stale once another process resumes a call; each resume runs
// without a registry message list. Tool steps alternate call, resume, call, resume.
type Boundary = 'same-process' | 'fresh-worker' | 'stale-message-list' | 'starting-process-tools';

class CrossProcessToolStepPubSub extends EventEmitterPubSub {
  toolSteps = 0;
  private startingList: MessageList | undefined;

  constructor(private readonly boundary: Boundary) {
    super();
  }

  override async publish(topic: string, event: Omit<Event, 'id' | 'createdAt'>, options?: any): Promise<void> {
    const data = event.data as { workflowId?: string; executionPath?: number[] } | undefined;
    if (
      this.boundary !== 'same-process' &&
      topic === 'workflows' &&
      event.type === 'workflow.step.run' &&
      data?.workflowId === DurableStepIds.AGENTIC_EXECUTION &&
      // One tool step per sibling call: [3,0], [3,1], ...
      data.executionPath?.length === 2 &&
      data.executionPath[0] === TOOL_STEP_PATH[0]
    ) {
      // The tool step belongs to the nested execution workflow; the registry is
      // keyed by the agent run, the only run in these tests.
      const step = this.toolSteps++;
      for (const runId of [...globalRunRegistry.keys()]) {
        const entry = globalRunRegistry.get(runId)!;
        if (this.boundary === 'starting-process-tools') {
          // The starting process keeps the list its LLM step built, assistant message included.
          this.startingList ??= entry.messageList;
          entry.messageList = step % 2 === 1 ? undefined : this.startingList;
        } else if (this.boundary === 'fresh-worker') {
          globalRunRegistry.delete(runId);
        } else if (entry.messageList) {
          const stale = new MessageList({ threadId: 'thread-1', resourceId: 'user-1' });
          // The starting process's list: recalled history plus this turn's input, no response.
          stale.add([...entry.messageList.get.remembered.db(), ...entry.messageList.get.input.db()], 'memory');
          entry.messageList = stale;
        }
      }
    }
    return super.publish(topic, event, options);
  }
}

function makeModel(toolCallIds = ['call-1'], toolNameOf: (toolCallId: string) => string = () => 'askColour') {
  let calls = 0;
  return new MockLanguageModelV2({
    doStream: async () => ({
      rawCall: { rawPrompt: null, rawSettings: {} },
      warnings: [],
      // Once the tool results are in, the model answers instead of calling the tools again.
      stream: convertArrayToReadableStream<any>(
        calls++ > 0
          ? [
              { type: 'stream-start', warnings: [] },
              { type: 'text-start', id: 'text-1' },
              { type: 'text-delta', id: 'text-1', delta: 'Thanks.' },
              { type: 'text-end', id: 'text-1' },
              { type: 'finish', finishReason: 'stop', usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 } },
            ]
          : [
              { type: 'stream-start', warnings: [] },
              { type: 'response-metadata', id: 'id-0', modelId: 'mock-model', timestamp: new Date(0) },
              ...toolCallIds.map(toolCallId => ({
                type: 'tool-call',
                toolCallType: 'function',
                toolCallId,
                toolName: toolNameOf(toolCallId),
                input: '{"question":"Favourite colour?"}',
                providerExecuted: false,
              })),
              {
                type: 'finish',
                finishReason: 'tool-calls',
                usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
              },
            ],
      ),
    }),
  });
}

// The tool step reads the saved tool call message by id; a cold resume recalls the thread.
// Fails both while `failing()` holds; each failure calls `onFail`.
async function failMemoryReads(memory: MockMemory, storage: InMemoryStore, failing: () => boolean, onFail = () => {}) {
  const recall = memory.recall.bind(memory);
  vi.spyOn(memory, 'recall').mockImplementation(async args => {
    if (failing()) {
      onFail();
      throw new Error('storage unavailable');
    }
    return recall(args);
  });
  const store = (await storage.getStore('memory'))!;
  const listMessagesById = store.listMessagesById.bind(store);
  vi.spyOn(store, 'listMessagesById').mockImplementation(async args => {
    if (failing()) {
      onFail();
      throw new Error('storage unavailable');
    }
    return listMessagesById(args);
  });
  return recall;
}

describe('evented agent cross-process tool suspension persistence (#30123)', () => {
  let pubsub: EventEmitterPubSub | undefined;
  let mastra: Mastra | undefined;
  const resumedRuns: string[] = [];

  afterEach(async () => {
    // A resume that ends paused on the next call keeps its in-flight marker, and run ids repeat across tests.
    for (const runId of resumedRuns.splice(0)) {
      clearResumeInFlight(runId, 'call-1');
      clearResumeInFlight(runId, 'call-2');
    }
    await mastra?.stopWorkers();
    globalRunRegistry.clear();
    await pubsub?.close();
  });

  const boundaries: Boundary[] = ['same-process', 'fresh-worker', 'stale-message-list'];
  it.each(boundaries.flatMap(boundary => (['suspension', 'approval'] as const).map(kind => ({ boundary, kind }))))(
    'saves the assistant tool call with its $kind metadata ($boundary)',
    async ({ boundary, kind }) => {
      pubsub = new CrossProcessToolStepPubSub(boundary);
      const storage = new InMemoryStore();
      const memory = new MockMemory({ storage });
      const askColour = createTool({
        id: 'askColour',
        description: 'Asks the user for a colour',
        inputSchema: z.object({ question: z.string() }),
        suspendSchema: z.object({ question: z.string() }),
        resumeSchema: z.object({ colour: z.string() }),
        requireApproval: kind === 'approval',
        execute: async (input, context: any) => {
          if (!context?.agent?.resumeData) return await context.agent.suspend({ question: input.question });
          return { colour: context.agent.resumeData.colour };
        },
      });
      const agent = new Agent({
        id: 'colour-agent',
        name: 'colour-agent',
        instructions: 'Ask for a colour.',
        model: makeModel() as any,
        tools: { askColour },
        memory,
      });
      const evented = createEventedAgent({ agent });
      mastra = new Mastra({ logger: false, storage, pubsub, agents: { [evented.id]: evented } });
      await mastra.startWorkers();

      const { output, cleanup } = await mastra.getAgentById(evented.id).stream('Ask me my colour', {
        memory: { thread: 'thread-1', resource: 'user-1' },
      });
      const types: string[] = [];
      for await (const chunk of output.fullStream) {
        types.push(chunk.type);
        // A suspended evented run keeps its stream open for the resume.
        if (chunk.type === 'tool-call-suspended' || chunk.type === 'tool-call-approval') break;
      }
      cleanup();
      expect(types).toContain(kind === 'approval' ? 'tool-call-approval' : 'tool-call-suspended');

      const { messages } = await memory.recall({ threadId: 'thread-1', resourceId: 'user-1', perPage: false });
      expect(messages.map(m => m.role)).toEqual(['user', 'assistant']);
      const assistant = messages[1]!;
      expect(
        assistant.content.parts.some(
          part => part.type === 'tool-invocation' && part.toolInvocation.toolCallId === 'call-1',
        ),
      ).toBe(true);
      const metadata = assistant.content.metadata as any;
      if (kind === 'approval') {
        expect(metadata?.pendingToolApprovals?.['call-1']).toMatchObject({
          toolCallId: 'call-1',
          toolName: 'askColour',
        });
      } else {
        expect(metadata?.suspendedTools?.['call-1']).toMatchObject({
          toolCallId: 'call-1',
          toolName: 'askColour',
          suspendPayload: { question: 'Favourite colour?' },
        });
      }
    },
    15_000,
  );

  it.each(
    (['fresh-worker', 'stale-message-list'] as const).flatMap(boundary =>
      (['suspension', 'approval'] as const).map(kind => ({ boundary, kind })),
    ),
  )(
    'still parks on the $kind when memory cannot be read in the tool step ($boundary)',
    async ({ boundary, kind }) => {
      const crossProcess = new CrossProcessToolStepPubSub(boundary);
      pubsub = crossProcess;
      const storage = new InMemoryStore();
      const memory = new MockMemory({ storage });
      // Storage goes down once the tool step starts; the LLM step's reads have already happened.
      await failMemoryReads(memory, storage, () => crossProcess.toolSteps > 0);
      const askColour = createTool({
        id: 'askColour',
        description: 'Asks the user for a colour',
        inputSchema: z.object({ question: z.string() }),
        suspendSchema: z.object({ question: z.string() }),
        resumeSchema: z.object({ colour: z.string() }),
        requireApproval: kind === 'approval',
        execute: async (input, context: any) => {
          if (!context?.agent?.resumeData) return await context.agent.suspend({ question: input.question });
          return { colour: context.agent.resumeData.colour };
        },
      });
      const agent = new Agent({
        id: 'colour-agent',
        name: 'colour-agent',
        instructions: 'Ask for a colour.',
        model: makeModel() as any,
        tools: { askColour },
        memory,
      });
      const evented = createEventedAgent({ agent });
      mastra = new Mastra({ logger: false, storage, pubsub, agents: { [evented.id]: evented } });
      await mastra.startWorkers();

      const { output, runId, cleanup } = await mastra.getAgentById(evented.id).stream('Ask me my colour', {
        memory: { thread: 'thread-1', resource: 'user-1' },
      });
      const types: string[] = [];
      for await (const chunk of output.fullStream) {
        types.push(chunk.type);
        if (chunk.type === 'tool-call-suspended' || chunk.type === 'tool-call-approval') break;
      }
      cleanup();
      expect(types).toContain(kind === 'approval' ? 'tool-call-approval' : 'tool-call-suspended');
      const workflows = (await storage.getStore('workflows'))!;
      await vi.waitFor(async () => {
        const persisted = await workflows.getWorkflowRunById({ runId, workflowName: DurableStepIds.AGENTIC_LOOP });
        const snapshot = typeof persisted?.snapshot === 'string' ? JSON.parse(persisted.snapshot) : persisted?.snapshot;
        expect(snapshot?.status).toBe('suspended');
      });
    },
    15_000,
  );

  it.each<Boundary>(['fresh-worker', 'stale-message-list'])(
    'saves the suspension on this turn, not an older turn outside the recalled history that reused the tool call id (%s)',
    async boundary => {
      pubsub = new CrossProcessToolStepPubSub(boundary);
      const storage = new InMemoryStore();
      // The older turn sits outside the recalled history, so the model step cannot see its call id
      // to rename the reused one: storage then holds two assistant messages with call-1.
      const memory = new MockMemory({ storage, options: { lastMessages: 1 } });
      await memory.saveThread({
        thread: { id: 'thread-1', resourceId: 'user-1', title: '', createdAt: new Date(0), updatedAt: new Date(0) },
      });
      await memory.saveMessages({
        messages: [
          {
            id: 'old-assistant',
            role: 'assistant',
            threadId: 'thread-1',
            resourceId: 'user-1',
            createdAt: new Date(0),
            content: {
              format: 2,
              parts: [
                {
                  type: 'tool-invocation',
                  toolInvocation: {
                    state: 'result',
                    toolCallId: 'call-1',
                    toolName: 'askColour',
                    args: { question: 'Favourite colour?' },
                    result: { colour: 'red' },
                  },
                },
              ],
            },
          },
          {
            id: 'old-reply',
            role: 'assistant',
            threadId: 'thread-1',
            resourceId: 'user-1',
            createdAt: new Date(1),
            content: { format: 2, parts: [{ type: 'text', text: 'Red it is.' }] },
          },
        ],
      });
      const askColour = createTool({
        id: 'askColour',
        description: 'Asks the user for a colour',
        inputSchema: z.object({ question: z.string() }),
        suspendSchema: z.object({ question: z.string() }),
        execute: async (input, context: any) => context.agent.suspend({ question: input.question }),
      });
      const agent = new Agent({
        id: 'colour-agent',
        name: 'colour-agent',
        instructions: 'Ask for a colour.',
        model: makeModel() as any,
        tools: { askColour },
        memory,
      });
      const evented = createEventedAgent({ agent });
      mastra = new Mastra({ logger: false, storage, pubsub, agents: { [evented.id]: evented } });
      await mastra.startWorkers();

      const { output, cleanup } = await mastra.getAgentById(evented.id).stream('Ask me again', {
        memory: { thread: 'thread-1', resource: 'user-1' },
      });
      for await (const chunk of output.fullStream) if (chunk.type === 'tool-call-suspended') break;
      cleanup();

      const { messages } = await memory.recall({ threadId: 'thread-1', resourceId: 'user-1', perPage: false });
      expect(messages.map(m => m.role)).toEqual(['assistant', 'assistant', 'user', 'assistant']);
      expect((messages[0]!.content.metadata as any)?.suspendedTools).toBeUndefined();
      expect((messages[0]!.content.parts[0] as any).toolInvocation.result).toEqual({ colour: 'red' });
      expect(Object.keys((messages[3]!.content.metadata as any)?.suspendedTools ?? {})).toEqual(['call-1']);
    },
    15_000,
  );

  const siblingBoundaries: Boundary[] = ['fresh-worker', 'starting-process-tools', 'stale-message-list'];
  it.each(
    siblingBoundaries.flatMap(boundary => (['suspension', 'approval'] as const).map(kind => ({ boundary, kind }))),
  )(
    'saves the next sibling $kind on the existing assistant row when it pauses in another process after a resume, and clears both once answered ($boundary)',
    async ({ boundary, kind }) => {
      pubsub = new CrossProcessToolStepPubSub(boundary);
      const storage = new InMemoryStore();
      const memory = new MockMemory({ storage });
      const pendingKey = kind === 'approval' ? 'pendingToolApprovals' : 'suspendedTools';
      const askColour = createTool({
        id: 'askColour',
        description: 'Asks the user for a colour',
        inputSchema: z.object({ question: z.string() }),
        suspendSchema: z.object({ question: z.string() }),
        resumeSchema: z.object({ colour: z.string() }),
        requireApproval: kind === 'approval',
        execute: async (input, context: any) => {
          if (kind === 'approval') return { colour: 'approved' };
          if (!context?.agent?.resumeData) return await context.agent.suspend({ question: input.question });
          return { colour: context.agent.resumeData.colour };
        },
      });
      const agent = new Agent({
        id: 'colour-agent',
        name: 'colour-agent',
        instructions: 'Ask for a colour.',
        model: makeModel(['call-1', 'call-2']) as any,
        tools: { askColour },
        memory,
      });
      const evented = createEventedAgent({ agent });
      mastra = new Mastra({ logger: false, storage, pubsub, agents: { [evented.id]: evented } });
      await mastra.startWorkers();
      const durable = mastra.getAgentById(evented.id) as any;
      const threadMemory = { thread: 'thread-1', resource: 'user-1' };
      const waitForPause = async (output: any) => {
        for await (const chunk of output.fullStream) {
          if (chunk.type === 'tool-call-suspended' || chunk.type === 'tool-call-approval') {
            return chunk.payload.toolCallId as string;
          }
        }
      };
      const answer = (toolCallId: string, colour: string) =>
        kind === 'approval'
          ? durable.approveToolCall({ runId: first.runId, toolCallId, memory: threadMemory })
          : durable.resumeStream({ colour }, { runId: first.runId, toolCallId, memory: threadMemory });

      const first = await durable.stream('Ask me twice', { memory: threadMemory });
      expect(await waitForPause(first.output)).toBe('call-1');
      first.cleanup();
      resumedRuns.push(first.runId);
      await new Promise(r => setTimeout(r, 200));

      // The evented loop runs sibling tool calls one at a time, so call-2 only runs once call-1 resumes.
      expect(await waitForPause(await answer('call-1', 'blue'))).toBe('call-2');

      const { messages } = await memory.recall({ threadId: 'thread-1', resourceId: 'user-1', perPage: false });
      expect(messages.map(m => m.role)).toEqual(['user', 'assistant']);
      expect(Object.keys((messages[1]!.content.metadata as any)?.[pendingKey] ?? {})).toEqual(['call-2']);

      // Answering call-2 completes the run; neither answered call may be left pending.
      const completed = await answer('call-2', 'green');
      for await (const chunk of completed.fullStream) if (chunk.type === 'finish') break;

      await vi.waitFor(async () => {
        const { messages: final } = await memory.recall({ threadId: 'thread-1', resourceId: 'user-1', perPage: false });
        const results = Object.fromEntries(
          final.flatMap(m =>
            m.content.parts.flatMap(part =>
              part.type === 'tool-invocation' && part.toolInvocation.state === 'result'
                ? [[part.toolInvocation.toolCallId, part.toolInvocation.result]]
                : [],
            ),
          ),
        );
        expect(results).toEqual(
          kind === 'approval'
            ? { 'call-1': { colour: 'approved' }, 'call-2': { colour: 'approved' } }
            : { 'call-1': { colour: 'blue' }, 'call-2': { colour: 'green' } },
        );
        const metadata = final.find(m => m.content.parts.some(part => part.type === 'tool-invocation'))!.content
          .metadata as any;
        expect(Object.keys(metadata?.suspendedTools ?? {})).toEqual([]);
        expect(Object.keys(metadata?.pendingToolApprovals ?? {})).toEqual([]);
      });
    },
    15_000,
  );

  it('keeps an answered sibling cleared when the next one writes a data part and suspends while memory cannot be read', async () => {
    const crossProcess = new CrossProcessToolStepPubSub('starting-process-tools');
    pubsub = crossProcess;
    const storage = new InMemoryStore();
    const memory = new MockMemory({ storage });
    // The third tool step is call-2 in the starting process, whose list still holds call-1's suspension.
    const recall = await failMemoryReads(memory, storage, () => crossProcess.toolSteps === 3);
    const askColour = createTool({
      id: 'askColour',
      description: 'Asks the user for a colour',
      inputSchema: z.object({ question: z.string() }),
      suspendSchema: z.object({ question: z.string() }),
      resumeSchema: z.object({ colour: z.string() }),
      execute: async (input, context: any) => {
        if (context?.agent?.resumeData) return { colour: context.agent.resumeData.colour };
        await context.writer?.custom({ type: 'data-progress', data: { asking: true } });
        return await context.agent.suspend({ question: input.question });
      },
    });
    const agent = new Agent({
      id: 'colour-agent',
      name: 'colour-agent',
      instructions: 'Ask for a colour.',
      model: makeModel(['call-1', 'call-2']) as any,
      tools: { askColour },
      memory,
    });
    const evented = createEventedAgent({ agent });
    mastra = new Mastra({ logger: false, storage, pubsub, agents: { [evented.id]: evented } });
    await mastra.startWorkers();
    const durable = mastra.getAgentById(evented.id) as any;
    const threadMemory = { thread: 'thread-1', resource: 'user-1' };
    const waitForPause = async (output: any) => {
      for await (const chunk of output.fullStream) {
        if (chunk.type === 'tool-call-suspended') return chunk.payload.toolCallId as string;
      }
    };

    const first = await durable.stream('Ask me twice', { memory: threadMemory });
    expect(await waitForPause(first.output)).toBe('call-1');
    first.cleanup();
    resumedRuns.push(first.runId);
    await new Promise(r => setTimeout(r, 200));

    const resumed = await durable.resumeStream(
      { colour: 'blue' },
      { runId: first.runId, toolCallId: 'call-1', memory: threadMemory },
    );
    expect(await waitForPause(resumed)).toBe('call-2');
    expect(crossProcess.toolSteps).toBe(3);

    const { messages } = await recall({ threadId: 'thread-1', resourceId: 'user-1', perPage: false });
    const assistant = messages.find(m => m.content.parts.some(part => part.type === 'tool-invocation'))!;
    expect(Object.keys((assistant.content.metadata as any)?.suspendedTools ?? {})).not.toContain('call-1');
    const workflows = (await storage.getStore('workflows'))!;
    await vi.waitFor(async () => {
      const persisted = await workflows.getWorkflowRunById({
        runId: first.runId,
        workflowName: DurableStepIds.AGENTIC_LOOP,
      });
      const snapshot = typeof persisted?.snapshot === 'string' ? JSON.parse(persisted.snapshot) : persisted?.snapshot;
      expect(snapshot?.status).toBe('suspended');
    });
  }, 15_000);
  it('keeps an answered sibling cleared when the next one starts as a background task in the starting process', async () => {
    const crossProcess = new CrossProcessToolStepPubSub('starting-process-tools');
    pubsub = crossProcess;
    const storage = new InMemoryStore();
    const memory = new MockMemory({ storage });
    const askColour = createTool({
      id: 'askColour',
      description: 'Asks the user for a colour',
      inputSchema: z.object({ question: z.string() }),
      suspendSchema: z.object({ question: z.string() }),
      resumeSchema: z.object({ colour: z.string() }),
      execute: async (input, context: any) => {
        if (context?.agent?.resumeData) return { colour: context.agent.resumeData.colour };
        return await context.agent.suspend({ question: input.question });
      },
    });
    let release!: () => void;
    const released = new Promise<void>(resolve => (release = resolve));
    const lookUp = createTool({
      id: 'lookUp',
      description: 'Looks the answer up in the background',
      inputSchema: z.object({ question: z.string() }),
      background: { enabled: true },
      execute: async () => {
        await released;
        return { colour: 'green' };
      },
    });
    const agent = new Agent({
      id: 'colour-agent',
      name: 'colour-agent',
      instructions: 'Ask for a colour.',
      model: makeModel(['call-1', 'call-2'], id => (id === 'call-1' ? 'askColour' : 'lookUp')) as any,
      tools: { askColour, lookUp },
      backgroundTasks: { tools: { lookUp: true } },
      memory,
    });
    const evented = createEventedAgent({ agent });
    mastra = new Mastra({
      logger: false,
      storage,
      pubsub,
      backgroundTasks: { enabled: true },
      agents: { [evented.id]: evented },
    });
    await mastra.startWorkers();
    const durable = mastra.getAgentById(evented.id) as any;
    const threadMemory = { thread: 'thread-1', resource: 'user-1' };

    const first = await durable.stream('Ask me, then look it up', { memory: threadMemory });
    for await (const chunk of first.output.fullStream) if (chunk.type === 'tool-call-suspended') break;
    first.cleanup();
    resumedRuns.push(first.runId);
    await new Promise(r => setTimeout(r, 200));

    // call-1 is answered in another process; call-2 then starts as a background task in the
    // starting process, whose list still holds call-1 suspended.
    const resumed = await durable.resumeStream(
      { colour: 'blue' },
      { runId: first.runId, toolCallId: 'call-1', memory: threadMemory },
    );
    const reading = (async () => {
      for await (const _chunk of resumed) {
      }
    })().catch(() => {});
    try {
      const assistant = await vi.waitFor(async () => {
        const { messages } = await memory.recall({ threadId: 'thread-1', resourceId: 'user-1', perPage: false });
        const message = messages.find(m => m.content.parts.some(part => part.type === 'tool-invocation'))!;
        // The background task's start was saved.
        expect((message.content.metadata as any)?.backgroundTasks?.['call-2']).toBeDefined();
        return message;
      });
      expect(crossProcess.toolSteps).toBe(3);
      expect(Object.keys((assistant.content.metadata as any)?.suspendedTools ?? {})).not.toContain('call-1');
    } finally {
      release();
      await reading;
    }
  }, 15_000);
  it('records a background suspension once the saved message can be read again after a failed start', async () => {
    const crossProcess = new CrossProcessToolStepPubSub('starting-process-tools');
    pubsub = crossProcess;
    const storage = new InMemoryStore();
    const memory = new MockMemory({ storage });
    let release!: () => void;
    let releasedFlag = false;
    const released = new Promise<void>(resolve => (release = resolve));
    let failedReads = 0;
    // Storage is unreadable only while call-2's background task starts in the starting process.
    const recall = await failMemoryReads(
      memory,
      storage,
      () => crossProcess.toolSteps === 3 && !releasedFlag,
      () => failedReads++,
    );
    const askColour = createTool({
      id: 'askColour',
      description: 'Asks the user for a colour',
      inputSchema: z.object({ question: z.string() }),
      suspendSchema: z.object({ question: z.string() }),
      resumeSchema: z.object({ colour: z.string() }),
      execute: async (input, context: any) => {
        if (context?.agent?.resumeData) return { colour: context.agent.resumeData.colour };
        return await context.agent.suspend({ question: input.question });
      },
    });
    const askLater = createTool({
      id: 'askLater',
      description: 'Asks again in the background',
      inputSchema: z.object({ question: z.string() }),
      background: { enabled: true },
      execute: async (input, context: any) => {
        await released;
        await context.agent.suspend({ question: input.question });
        return { colour: '' };
      },
    });
    const agent = new Agent({
      id: 'colour-agent',
      name: 'colour-agent',
      instructions: 'Ask for a colour.',
      model: makeModel(['call-1', 'call-2'], id => (id === 'call-1' ? 'askColour' : 'askLater')) as any,
      tools: { askColour, askLater },
      backgroundTasks: { tools: { askLater: true } },
      memory,
    });
    const evented = createEventedAgent({ agent });
    mastra = new Mastra({
      logger: false,
      storage,
      pubsub,
      backgroundTasks: { enabled: true },
      agents: { [evented.id]: evented },
    });
    await mastra.startWorkers();
    const durable = mastra.getAgentById(evented.id) as any;
    const threadMemory = { thread: 'thread-1', resource: 'user-1' };

    const first = await durable.stream('Ask me, then ask again later', { memory: threadMemory });
    for await (const chunk of first.output.fullStream) if (chunk.type === 'tool-call-suspended') break;
    first.cleanup();
    resumedRuns.push(first.runId);
    await new Promise(r => setTimeout(r, 200));

    const resumed = await durable.resumeStream(
      { colour: 'blue' },
      { runId: first.runId, toolCallId: 'call-1', memory: threadMemory },
    );
    const reading = (async () => {
      for await (const _chunk of resumed) {
      }
    })().catch(() => {});
    const suspendedTools = async () => {
      const { messages } = await recall({ threadId: 'thread-1', resourceId: 'user-1', perPage: false });
      const assistant = messages.find(m => m.content.parts.some(part => part.type === 'tool-invocation'));
      return (assistant?.content.metadata as any)?.suspendedTools ?? {};
    };
    try {
      await vi.waitFor(() => expect(failedReads).toBeGreaterThan(0));
      await new Promise(r => setTimeout(r, 300));
    } finally {
      releasedFlag = true;
      release();
    }
    try {
      // The pause is saved on the message, and the answered call-1 stays answered.
      await vi.waitFor(async () => expect(Object.keys(await suspendedTools())).toEqual(['call-2']), {
        timeout: 5_000,
        interval: 50,
      });
    } finally {
      await Promise.race([reading, new Promise(r => setTimeout(r, 500))]);
    }
  }, 20_000);

  it('keeps an answered sibling cleared through the run finish when the background start cannot read the saved message', async () => {
    const crossProcess = new CrossProcessToolStepPubSub('starting-process-tools');
    pubsub = crossProcess;
    const storage = new InMemoryStore();
    const memory = new MockMemory({ storage });
    let release!: () => void;
    let releasedFlag = false;
    const released = new Promise<void>(resolve => (release = resolve));
    let failedRecalls = 0;
    // Storage is unreadable only while call-2's background task starts in the starting process.
    const recall = await failMemoryReads(
      memory,
      storage,
      () => crossProcess.toolSteps === 3 && !releasedFlag,
      () => failedRecalls++,
    );
    const askColour = createTool({
      id: 'askColour',
      description: 'Asks the user for a colour',
      inputSchema: z.object({ question: z.string() }),
      suspendSchema: z.object({ question: z.string() }),
      resumeSchema: z.object({ colour: z.string() }),
      execute: async (input, context: any) => {
        if (context?.agent?.resumeData) return { colour: context.agent.resumeData.colour };
        return await context.agent.suspend({ question: input.question });
      },
    });
    const lookUp = createTool({
      id: 'lookUp',
      description: 'Looks the answer up in the background',
      inputSchema: z.object({ question: z.string() }),
      background: { enabled: true },
      execute: async () => {
        await released;
        return { colour: 'green' };
      },
    });
    const agent = new Agent({
      id: 'colour-agent',
      name: 'colour-agent',
      instructions: 'Ask for a colour.',
      model: makeModel(['call-1', 'call-2'], id => (id === 'call-1' ? 'askColour' : 'lookUp')) as any,
      tools: { askColour, lookUp },
      backgroundTasks: { tools: { lookUp: true } },
      memory,
    });
    const evented = createEventedAgent({ agent });
    mastra = new Mastra({
      logger: false,
      storage,
      pubsub,
      backgroundTasks: { enabled: true },
      agents: { [evented.id]: evented },
    });
    await mastra.startWorkers();
    const durable = mastra.getAgentById(evented.id) as any;
    const threadMemory = { thread: 'thread-1', resource: 'user-1' };

    const first = await durable.stream('Ask me, then look it up', { memory: threadMemory });
    for await (const chunk of first.output.fullStream) if (chunk.type === 'tool-call-suspended') break;
    first.cleanup();
    resumedRuns.push(first.runId);
    await new Promise(r => setTimeout(r, 200));

    // Every row written after call-1 is answered; none may carry call-1 as still suspended.
    const memoryStore = (await storage.getStore('memory'))!;
    const saveMessages = memoryStore.saveMessages.bind(memoryStore);
    const staleWrites: string[] = [];
    // Writes of the tool call message after the failed recall, with each call's state.
    const writesAfterFailure: Array<{ finish: boolean; calls: Record<string, string> }> = [];
    vi.spyOn(memoryStore, 'saveMessages').mockImplementation(async (args: any) => {
      for (const m of args.messages) {
        const calls = Object.fromEntries(
          (m.content?.parts ?? [])
            .filter((part: any) => part.type === 'tool-invocation')
            .map((part: any) => [part.toolInvocation.toolCallId, part.toolInvocation.state]),
        );
        // The run's finish save is the one made from the finish side effects.
        const finish = /runDurableFinishSideEffects/.test(new Error().stack ?? '');
        if (failedRecalls > 0 && Object.keys(calls).length) writesAfterFailure.push({ finish, calls });
      }
      for (const m of args.messages)
        if ((m.content?.metadata as any)?.suspendedTools?.['call-1'])
          staleWrites.push(`releasedFlag=${releasedFlag} toolSteps=${crossProcess.toolSteps}`);
      return saveMessages(args);
    });
    const resumed = await durable.resumeStream(
      { colour: 'blue' },
      { runId: first.runId, toolCallId: 'call-1', memory: threadMemory },
    );
    const reading = (async () => {
      for await (const _chunk of resumed) {
      }
    })().catch(() => {});
    try {
      await vi.waitFor(() => expect(failedRecalls).toBeGreaterThan(0));
      await new Promise(r => setTimeout(r, 300));
    } finally {
      releasedFlag = true;
      release();
      await reading;
    }
    await new Promise(r => setTimeout(r, 300));
    const { messages } = await recall({ threadId: 'thread-1', resourceId: 'user-1', perPage: false });
    const assistant = messages.find(m => m.content.parts.some(part => part.type === 'tool-invocation'))!;
    expect(staleWrites).toEqual([]);
    // The finish save ran after the failed recall and wrote the answered copy, not call-1's stale one.
    expect(writesAfterFailure).toContainEqual({ finish: true, calls: { 'call-1': 'result', 'call-2': 'result' } });
    expect(Object.keys((assistant.content.metadata as any)?.suspendedTools ?? {})).not.toContain('call-1');
  }, 20_000);

  // A background suspension refreshes the retained tool call message from storage before saving it. A
  // sibling's completed result applied in memory, but not saved yet, must survive that refresh.
  it.each(['before', 'after'] as const)(
    'keeps a sibling background result applied %s the suspending task reads the saved message',
    async order => {
      pubsub = new CrossProcessToolStepPubSub('same-process');
      const storage = new InMemoryStore();
      const memory = new MockMemory({ storage });
      let releaseLookUp!: () => void;
      const lookUpReleased = new Promise<void>(resolve => (releaseLookUp = resolve));
      let suspending = false;
      let interleaved = false;
      let callOneApplied = false;
      let runId: string | undefined;
      const lookUpApplied = () =>
        vi.waitFor(() => {
          const parts = globalRunRegistry
            .get(runId!)
            ?.messageList?.get.all.db()
            .flatMap(m => m.content.parts ?? []);
          const done = parts?.some(
            part =>
              part.type === 'tool-invocation' &&
              part.toolInvocation.toolCallId === 'call-1' &&
              (part.providerMetadata as any)?.mastra?.backgroundTask?.status === 'completed',
          );
          expect(done).toBe(true);
        });
      // Each save of the tool call message once call-1 completed in memory: call-1's background status,
      // and whether call-2 is suspended.
      const saved: [string | undefined, boolean][] = [];
      const saveMessages = memory.saveMessages.bind(memory);
      vi.spyOn(memory, 'saveMessages').mockImplementation(async (args: any) => {
        for (const message of args.messages) {
          const status = (toolCallId: string) =>
            message.content?.parts?.find(
              (p: any) => p.type === 'tool-invocation' && p.toolInvocation.toolCallId === toolCallId,
            )?.providerMetadata?.mastra?.backgroundTask?.status;
          if (callOneApplied && status('call-1'))
            saved.push([status('call-1'), !!message.content.metadata?.suspendedTools?.['call-2']]);
        }
        return saveMessages(args);
      });
      const store = (await storage.getStore('memory'))!;
      const listMessagesById = store.listMessagesById.bind(store);
      vi.spyOn(store, 'listMessagesById').mockImplementation(async args => {
        // The first read after call-2 suspends is its refresh; let call-1 complete around it.
        if (!suspending || interleaved) return listMessagesById(args);
        interleaved = true;
        if (order === 'before') {
          releaseLookUp();
          await lookUpApplied();
          callOneApplied = true;
          return listMessagesById(args);
        }
        const saved = await listMessagesById(args);
        releaseLookUp();
        await lookUpApplied();
        callOneApplied = true;
        return saved;
      });
      const lookUp = createTool({
        id: 'lookUp',
        description: 'Looks the answer up in the background',
        inputSchema: z.object({ question: z.string() }),
        background: { enabled: true },
        execute: async () => {
          await lookUpReleased;
          return { colour: 'green' };
        },
      });
      const askLater = createTool({
        id: 'askLater',
        description: 'Asks in the background',
        inputSchema: z.object({ question: z.string() }),
        background: { enabled: true },
        execute: async (input, context: any) => {
          // Both tasks have started (and saved their start) before this one suspends.
          await new Promise(r => setTimeout(r, 200));
          suspending = true;
          await context.agent.suspend({ question: input.question });
          return { colour: '' };
        },
      });
      const agent = new Agent({
        id: 'colour-agent',
        name: 'colour-agent',
        instructions: 'Ask for a colour.',
        model: makeModel(['call-1', 'call-2'], id => (id === 'call-1' ? 'lookUp' : 'askLater')) as any,
        tools: { lookUp, askLater },
        backgroundTasks: { tools: { lookUp: true, askLater: true } },
        memory,
      });
      const evented = createEventedAgent({ agent });
      mastra = new Mastra({
        logger: false,
        storage,
        pubsub,
        backgroundTasks: { enabled: true },
        agents: { [evented.id]: evented },
      });
      await mastra.startWorkers();
      const durable = mastra.getAgentById(evented.id) as any;
      const first = await durable.stream('Look it up and ask me', {
        memory: { thread: 'thread-1', resource: 'user-1' },
      });
      runId = first.runId;
      const reading = (async () => {
        for await (const _chunk of first.output.fullStream) {
        }
      })().catch(() => {});
      try {
        // call-2's suspension is saved after call-1 completed in memory, and no save drops call-1's result.
        await vi.waitFor(() => expect(saved.some(([, callTwoSuspended]) => callTwoSuspended)).toBe(true), {
          timeout: 8_000,
          interval: 50,
        });
        expect(saved.map(([callOne]) => callOne)).not.toContain('running');
      } finally {
        releaseLookUp();
        first.cleanup();
        await Promise.race([reading, new Promise(r => setTimeout(r, 500))]);
      }
    },
    15_000,
  );
});
