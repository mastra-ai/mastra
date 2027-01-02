/**
 * Observational memory's per-step save was invisible in traces: it ran inside `memory: recall` with
 * no span of its own, so a slow recall could not be split into the save and the rest. The save now
 * opens `memory: save` under `memory: recall`, and recall carries the time of each of its phases.
 *
 * Runs the real processor, engine and Memory over in-memory storage. Only the tracer is a recorder:
 * this package has no tracing implementation to depend on, and the span tree is what is asserted.
 */
import { MockLanguageModelV2 } from '@internal/ai-sdk-v5/test';
import type { MastraDBMessage } from '@mastra/core/agent';
import { MessageList } from '@mastra/core/agent';
import { RequestContext } from '@mastra/core/di';
import { createObservabilityContext } from '@mastra/core/observability';
import { InMemoryStore } from '@mastra/core/storage';
import { describe, expect, it, vi } from 'vitest';

import { Memory } from '../../../index';
import { ObservationalMemoryProcessor } from '../processor';

class RecordedSpan {
  readonly children: RecordedSpan[] = [];
  metadata: Record<string, any> = {};
  attributes: Record<string, any>;
  ended = false;
  failure?: Error;
  readonly name: string;

  constructor(options: { name: string; attributes?: Record<string, any> }) {
    this.name = options.name;
    this.attributes = { ...options.attributes };
  }

  createChildSpan(options: { name: string; attributes?: Record<string, any> }) {
    const child = new RecordedSpan(options);
    this.children.push(child);
    return child;
  }

  update(options: { metadata?: Record<string, any> }) {
    this.metadata = { ...this.metadata, ...options.metadata };
  }

  end(options?: { metadata?: Record<string, any>; attributes?: Record<string, any> }) {
    this.ended = true;
    this.metadata = { ...this.metadata, ...options?.metadata };
    this.attributes = { ...this.attributes, ...options?.attributes };
  }

  error(options: { error: Error }) {
    this.failure = options.error;
    this.ended = true;
  }
}

const threadId = 'recall-span-thread';
const resourceId = 'recall-span-resource';

function message(id: string, role: 'user' | 'assistant', text: string): MastraDBMessage {
  return {
    id,
    role,
    type: 'text',
    threadId,
    resourceId,
    createdAt: new Date(),
    content: { format: 2, parts: [{ type: 'text', text }] },
  };
}

describe('observational memory recall span', () => {
  it('links the buffered save from Memory’s own processor to the recall span', async () => {
    const memory = new Memory({
      storage: new InMemoryStore(),
      options: {
        observationalMemory: {
          scope: 'thread',
          observation: { model: new MockLanguageModelV2(), messageTokens: 50_000, bufferTokens: 200 },
          reflection: { model: new MockLanguageModelV2(), observationTokens: 50_000 },
        },
      },
    });
    await memory.saveThread({
      thread: { id: threadId, resourceId, title: 'Recall span', createdAt: new Date(), updatedAt: new Date() },
    });
    const engine = await memory.omEngine;
    const processor = (await memory.getInputProcessors()).find(p => p instanceof ObservationalMemoryProcessor)!;
    const buffer = vi
      .spyOn(engine!, 'buffer')
      .mockImplementation(async ({ record }) => ({ buffered: false, record: record! }));
    const requestContext = new RequestContext();
    requestContext.set('MastraMemory', { thread: { id: threadId }, resourceId });

    const messageList = new MessageList({ threadId, resourceId });
    messageList.add(message('user-1', 'user', 'What is the weather? '.repeat(300)), 'input');
    const state: Record<string, unknown> = {};
    // What the processor runner passes: its own span around the call is the current span.
    const step = (stepNumber: number, recall: RecordedSpan) =>
      processor.processInputStep({
        messageList,
        messages: messageList.get.all.db(),
        requestContext,
        stepNumber,
        state,
        steps: [],
        systemMessages: [],
        model: new MockLanguageModelV2() as any,
        retryCount: 0,
        abort: ((reason?: string) => {
          throw new Error(reason);
        }) as any,
        abortSignal: new AbortController().signal,
        ...createObservabilityContext({ currentSpan: recall as any }),
      } as any);

    const firstRecall = new RecordedSpan({ name: 'memory: recall' });
    await step(0, firstRecall);
    expect(buffer).toHaveBeenCalledOnce();
    expect(firstRecall.children.map(child => child.name)).toContain('memory: save');
  });

  it("shows the step's save as a `memory: save` child and the time of each recall phase", async () => {
    const memory = new Memory({
      storage: new InMemoryStore(),
      options: {
        observationalMemory: {
          scope: 'thread',
          // Far below the threshold, so no observation runs and the step only saves and recalls.
          observation: { model: new MockLanguageModelV2(), messageTokens: 50_000, bufferTokens: false },
          reflection: { model: new MockLanguageModelV2(), observationTokens: 50_000 },
        },
      },
    });
    await memory.saveThread({
      thread: { id: threadId, resourceId, title: 'Recall span', createdAt: new Date(), updatedAt: new Date() },
    });
    const engine = await memory.omEngine;
    const processor = new ObservationalMemoryProcessor(engine!, memory);
    const requestContext = new RequestContext();
    requestContext.set('MastraMemory', { thread: { id: threadId }, resourceId });

    const messageList = new MessageList({ threadId, resourceId });
    messageList.add(message('user-1', 'user', 'What is the weather?'), 'input');
    const state: Record<string, unknown> = {};
    // What the processor runner passes: its own span around the call is the current span.
    const step = (stepNumber: number, recall: RecordedSpan) =>
      processor.processInputStep({
        messageList,
        messages: messageList.get.all.db(),
        requestContext,
        stepNumber,
        state,
        steps: [],
        systemMessages: [],
        model: new MockLanguageModelV2() as any,
        retryCount: 0,
        abort: ((reason?: string) => {
          throw new Error(reason);
        }) as any,
        abortSignal: new AbortController().signal,
        ...createObservabilityContext({ currentSpan: recall as any }),
      } as any);

    const firstRecall = new RecordedSpan({ name: 'memory: recall' });
    await step(0, firstRecall);
    // Loading the turn happens once, on the step that begins it.
    expect(Object.keys(firstRecall.metadata.phasesMs)).toContain('turnStart');
    messageList.add(message('assistant-1', 'assistant', 'Let me check.'), 'response');

    // Step 1 saves what step 0 produced before it recalls.
    const recall = new RecordedSpan({ name: 'memory: recall' });
    await step(1, recall);

    const saves = recall.children.filter(child => child.name === 'memory: save');
    expect(saves).toHaveLength(1);
    expect(saves[0]!.ended).toBe(true);
    expect(saves[0]!.failure).toBeUndefined();
    expect(saves[0]!.attributes).toMatchObject({ operationType: 'save', messageCount: 2 });
    expect(Object.keys(saves[0]!.metadata.phasesMs)).toEqual(['mutationChecks', 'write', 'validate', 'vectors']);

    // Deployments tell turn-start steps apart by `turnStart`, so a step inside the turn must not record it.
    expect(Object.keys(recall.metadata.phasesMs)).not.toContain('turnStart');
    expect(Object.keys(recall.metadata.phasesMs)).toEqual(
      expect.arrayContaining(['gatewayCheck', 'status', 'save', 'buildSystemMessages', 'threadRead', 'pendingTokens']),
    );
    // The save really happened, so the span stands for stored rows.
    const stored = await memory.recall({ threadId, resourceId });
    expect(stored.messages.map(stored => stored.id)).toEqual(['user-1', 'assistant-1']);
  });

  it('records the phases of a read-only step, which loads context but starts no turn', async () => {
    const memory = new Memory({
      storage: new InMemoryStore(),
      options: {
        observationalMemory: {
          scope: 'thread',
          observation: { model: new MockLanguageModelV2(), messageTokens: 50_000, bufferTokens: false },
          reflection: { model: new MockLanguageModelV2(), observationTokens: 50_000 },
        },
      },
    });
    await memory.saveThread({
      thread: { id: threadId, resourceId, title: 'Recall span', createdAt: new Date(), updatedAt: new Date() },
    });
    const processor = new ObservationalMemoryProcessor((await memory.omEngine)!, memory);
    const requestContext = new RequestContext();
    requestContext.set('MastraMemory', { thread: { id: threadId }, resourceId, memoryConfig: { readOnly: true } });
    const messageList = new MessageList({ threadId, resourceId });
    messageList.add(message('user-1', 'user', 'What is the weather?'), 'input');
    const recall = new RecordedSpan({ name: 'memory: recall' });

    await processor.processInputStep({
      messageList,
      messages: messageList.get.all.db(),
      requestContext,
      stepNumber: 0,
      state: {},
      steps: [],
      systemMessages: [],
      model: new MockLanguageModelV2() as any,
      retryCount: 0,
      abort: (() => {}) as any,
      abortSignal: new AbortController().signal,
      ...createObservabilityContext({ currentSpan: recall as any }),
    } as any);

    expect(Object.keys(recall.metadata.phasesMs).sort()).toEqual([
      'buildSystemMessages',
      'gatewayCheck',
      'loadContext',
    ]);
    expect(recall.children).toEqual([]);
  });
});
