/**
 * ObservationalMemory Public API Tests
 *
 * Comprehensive tests for the ObservationalMemory class public API.
 * Tests each public method directly — getStatus, observe, buffer, activate,
 * reflect, buildContextSystemMessage, getResolvedConfig, clear, getHistory,
 * getOtherThreadsContext, waitForBuffering — including edge cases, error
 * paths, and interactions between methods.
 *
 * Does NOT test through the processor or agent integration layer.
 */

import { MockLanguageModelV2, convertArrayToReadableStream } from '@internal/ai-sdk-v5/test';
import { MessageList } from '@mastra/core/agent';
import type { MastraDBMessage, MastraMessageContentV2 } from '@mastra/core/agent';
import {
  MASTRA_THREAD_BRANCH_METADATA_KEY,
  MASTRA_THREAD_BRANCH_PARENT_METADATA_KEY,
  MASTRA_THREAD_BRANCH_STATE_METADATA_KEY,
  getThreadOMMetadata,
  setThreadOMMetadata,
} from '@mastra/core/memory';
import { createObservabilityContext } from '@mastra/core/observability';
import { InMemoryMemory, InMemoryDB } from '@mastra/core/storage';
import { describe, it, expect, beforeEach, vi } from 'vitest';

import { BufferingCoordinator } from '../buffering-coordinator';
import { Extractor } from '../extractor';
import { skillResultRedactor } from '../hooks';
import { getBufferedChunks } from '../message-utils';
import { ModelByInputTokens } from '../model-by-input-tokens';
import { ObservationStrategy } from '../observation-strategies';
import { ObservationalMemory } from '../observational-memory';
import { ObserverRunner } from '../observer-runner';
import type { ActivationTTL, ContinuationHintsConfig, ObserveHooks } from '../types';

// =============================================================================
// Helpers
// =============================================================================

function createInMemoryStorage(): InMemoryMemory {
  return new InMemoryMemory({ db: new InMemoryDB() });
}

// A state signal on another lane: `stateId` picks it.
function createStateSignal(id: string, stateId: string, text: string, createdAt = new Date()): MastraDBMessage {
  return {
    id,
    role: 'signal',
    type: stateId,
    createdAt,
    content: {
      format: 2,
      parts: [{ type: 'text', text }],
      metadata: {
        signal: {
          id,
          type: 'state',
          tagName: stateId,
          createdAt: createdAt.toISOString(),
          metadata: { state: { id: stateId, cacheKey: `${stateId}-cache-key`, mode: 'snapshot' } },
        },
      },
    },
  };
}

function createTestMessage(
  content: string,
  role: 'user' | 'assistant' = 'user',
  id?: string,
  createdAt?: Date,
): MastraDBMessage {
  return {
    id: id ?? `msg-${Math.random().toString(36).slice(2)}`,
    role,
    content: { format: 2, parts: [{ type: 'text', text: content }] } as MastraMessageContentV2,
    type: 'text',
    createdAt: createdAt ?? new Date(),
  };
}

function createWorkingMemoryStateSignal(id: string, createdAt = new Date()): MastraDBMessage {
  return {
    id,
    role: 'signal',
    type: 'working-memory',
    createdAt,
    content: {
      format: 2,
      parts: [{ type: 'text', text: '# User\n- responseFormat: format-a; format-b' }],
      metadata: {
        signal: {
          id,
          type: 'state',
          tagName: 'working-memory',
          createdAt: createdAt.toISOString(),
          metadata: {
            state: {
              id: 'working-memory',
              cacheKey: 'working-memory-cache-key',
              mode: 'snapshot',
            },
          },
        },
      },
    },
  };
}

/**
 * Build an assistant message that activates a skill the way the pipeline
 * persists it: the call streams in first, the result then merges into it, so a
 * single terminal `state: 'result'` part carries the tool name and arguments.
 * Returning it through `MessageList` keeps the fixture honest instead of
 * hand-writing a call part + result part pair that never reaches storage.
 */
function createPersistedSkillMessage(
  id: string,
  threadId: string,
  result = 'SECRET_SKILL_INSTRUCTIONS',
): MastraDBMessage {
  const messageList = new MessageList();
  const createdAt = new Date();
  messageList.add(
    {
      ...createTestMessage('', 'assistant', id, createdAt),
      threadId,
      content: {
        format: 2,
        parts: [
          {
            type: 'tool-invocation',
            toolInvocation: { state: 'call', toolCallId: 'skill-call', toolName: 'skill', args: { name: 'pdf' } },
          },
        ],
      } as MastraMessageContentV2,
    },
    'response',
  );
  messageList.add(
    {
      ...createTestMessage('', 'assistant', id, createdAt),
      threadId,
      content: {
        format: 2,
        parts: [
          {
            type: 'tool-invocation',
            toolInvocation: {
              state: 'result',
              toolCallId: 'skill-call',
              toolName: 'skill',
              args: { name: 'pdf' },
              result,
            },
          },
        ],
      } as MastraMessageContentV2,
    },
    'response',
  );
  return messageList.get.all.db()[0]!;
}

/** Generate N messages with padding to exceed token thresholds. */
function createBulkMessages(count: number, threadId: string, startTime?: number): MastraDBMessage[] {
  const base = startTime ?? Date.now() - count * 1000;
  return Array.from({ length: count }, (_, i) => ({
    ...createTestMessage(
      `Message ${i}: `.padEnd(200, 'x'),
      i % 2 === 0 ? 'user' : 'assistant',
      `${threadId}-msg-${i}`,
      new Date(base + i * 1000),
    ),
    threadId,
  }));
}

function createMockObserverModel(
  observationOverride?: string,
  providerMetadata?: Record<string, Record<string, unknown>>,
) {
  const observationText =
    observationOverride ??
    `<observations>
* User discussed various topics in the conversation
* Assistant provided helpful responses
</observations>
<current-task>
- Primary: Continue conversation
</current-task>
<suggested-response>
Continue helping the user
</suggested-response>`;

  return new MockLanguageModelV2({
    doGenerate: async () => ({
      rawCall: { rawPrompt: null, rawSettings: {} },
      finishReason: 'stop',
      usage: { inputTokens: 100, outputTokens: 50, totalTokens: 150 },
      warnings: [],
      content: [{ type: 'text', text: observationText }],
      ...(providerMetadata ? { providerMetadata } : {}),
    }),
    doStream: async () => ({
      stream: convertArrayToReadableStream([
        { type: 'stream-start', warnings: [] },
        { type: 'response-metadata', id: 'obs-1', modelId: 'mock-observer', timestamp: new Date() },
        { type: 'text-start', id: 'text-1' },
        { type: 'text-delta', id: 'text-1', delta: observationText },
        { type: 'text-end', id: 'text-1' },
        {
          type: 'finish',
          finishReason: 'stop',
          usage: { inputTokens: 100, outputTokens: 50, totalTokens: 150 },
          ...(providerMetadata ? { providerMetadata } : {}),
        },
      ]),
      rawCall: { rawPrompt: null, rawSettings: {} },
      warnings: [],
    }),
  } as any);
}

function createMockReflectorModel(
  reflectedObservations?: string,
  providerMetadata?: Record<string, Record<string, unknown>>,
) {
  const text =
    reflectedObservations ??
    `<observations>
* Condensed: User and assistant had a productive conversation about testing
</observations>`;

  return new MockLanguageModelV2({
    doGenerate: async () => ({
      rawCall: { rawPrompt: null, rawSettings: {} },
      finishReason: 'stop',
      usage: { inputTokens: 50, outputTokens: 30, totalTokens: 80 },
      warnings: [],
      content: [{ type: 'text', text }],
      ...(providerMetadata ? { providerMetadata } : {}),
    }),
    doStream: async () => ({
      stream: convertArrayToReadableStream([
        { type: 'stream-start', warnings: [] },
        { type: 'response-metadata', id: 'ref-1', modelId: 'mock-reflector', timestamp: new Date() },
        { type: 'text-start', id: 'text-1' },
        { type: 'text-delta', id: 'text-1', delta: text },
        { type: 'text-end', id: 'text-1' },
        {
          type: 'finish',
          finishReason: 'stop',
          usage: { inputTokens: 50, outputTokens: 30, totalTokens: 80 },
          ...(providerMetadata ? { providerMetadata } : {}),
        },
      ]),
      rawCall: { rawPrompt: null, rawSettings: {} },
      warnings: [],
    }),
  } as any);
}

function createOM(
  storage: InMemoryMemory,
  opts?: {
    messageTokens?: number;
    bufferTokens?: number | false;
    observationTokens?: number;
    scope?: 'thread' | 'resource';
    observerModel?: any;
    reflectorModel?: any;
    observationExtract?: Extractor<any>[];
    reflectionExtract?: Extractor<any>[];
    observationContinuationHints?: ContinuationHintsConfig;
    reflectionContinuationHints?: ContinuationHintsConfig;
    observationMaxRetries?: number;
    observationFailurePolicy?: 'abort' | 'continue';
    reflectionMaxRetries?: number;
    reflectionFailurePolicy?: 'abort' | 'continue';
    activateAfterIdle?: ActivationTTL;
    hooks?: ObserveHooks;
    hookExecution?: 'non-blocking' | 'await';
  },
) {
  return new ObservationalMemory({
    storage,
    scope: opts?.scope ?? 'thread',
    activateAfterIdle: opts?.activateAfterIdle,
    hooks: opts?.hooks,
    hookExecution: opts?.hookExecution,
    observation: {
      model: opts?.observerModel ?? createMockObserverModel(),
      messageTokens: opts?.messageTokens ?? 100,
      bufferTokens: opts?.bufferTokens ?? false,
      extract: opts?.observationExtract,
      continuationHints: opts?.observationContinuationHints,
      maxRetries: opts?.observationMaxRetries,
      failurePolicy: opts?.observationFailurePolicy,
    },
    reflection: {
      model: opts?.reflectorModel ?? createMockReflectorModel(),
      observationTokens: opts?.observationTokens ?? 50_000,
      extract: opts?.reflectionExtract,
      continuationHints: opts?.reflectionContinuationHints,
      maxRetries: opts?.reflectionMaxRetries,
      failurePolicy: opts?.reflectionFailurePolicy,
    },
  });
}

// Clean up static maps between ALL tests to prevent ordering-dependent failures
beforeEach(() => {
  BufferingCoordinator.asyncBufferingOps.clear();
  BufferingCoordinator.pendingChunkWrites.clear();
  BufferingCoordinator.lastBufferedBoundary.clear();
  BufferingCoordinator.observationBoundaryOwners.clear();
  BufferingCoordinator.lastBufferedAtTime.clear();
  BufferingCoordinator.reflectionBufferCycleIds.clear();
});

// =============================================================================
// getStatus()
// =============================================================================

describe('getStatus()', () => {
  let storage: InMemoryMemory;
  let om: ObservationalMemory;
  const threadId = 'status-thread';

  beforeEach(() => {
    storage = createInMemoryStorage();
    om = createOM(storage);
  });

  it('should return a fresh record with zero tokens when no messages exist', async () => {
    const status = await om.getStatus({ threadId });

    expect(status.record).toBeTruthy();
    expect(status.pendingTokens).toBe(0);
    expect(status.shouldObserve).toBe(false);
    expect(status.shouldBuffer).toBe(false);
    expect(status.shouldReflect).toBe(false);
    expect(status.bufferedChunkCount).toBe(0);
    expect(status.bufferedChunkTokens).toBe(0);
    expect(status.canActivate).toBe(false);
  });

  it('should report shouldObserve=true when messages exceed threshold', async () => {
    await storage.saveMessages({ messages: createBulkMessages(10, threadId) });

    const status = await om.getStatus({ threadId });

    expect(status.shouldObserve).toBe(true);
    expect(status.pendingTokens).toBeGreaterThan(0);
    expect(status.threshold).toBeGreaterThan(0);
  });

  it('should report shouldObserve=false when messages are below threshold', async () => {
    await storage.saveMessages({ messages: [{ ...createTestMessage('Hi'), threadId }] });

    const status = await om.getStatus({ threadId });

    expect(status.shouldObserve).toBe(false);
  });

  it('should report canActivate=true when buffered chunks exist', async () => {
    const omBuf = createOM(storage, { messageTokens: 500, bufferTokens: 0.2 });
    await storage.saveMessages({ messages: createBulkMessages(5, threadId) });

    // Buffer to create chunks
    await omBuf.buffer({ threadId });

    const status = await omBuf.getStatus({ threadId });
    expect(status.canActivate).toBe(true);
    expect(status.bufferedChunkCount).toBeGreaterThan(0);
  });

  it('should update after observation reduces pending tokens', async () => {
    await storage.saveMessages({ messages: createBulkMessages(10, threadId) });

    const before = await om.getStatus({ threadId });
    expect(before.shouldObserve).toBe(true);

    await om.observe({ threadId });

    const after = await om.getStatus({ threadId });
    // After observation, pending should be 0 or much lower (no new messages added)
    expect(after.pendingTokens).toBe(0);
    expect(after.shouldObserve).toBe(false);
  });

  it('should report shouldReflect=true when observation tokens exceed reflection threshold', async () => {
    // Low reflection threshold
    const omLow = createOM(storage, { observationTokens: 10 });
    await storage.saveMessages({ messages: createBulkMessages(10, threadId) });

    // Observe to create observations
    await omLow.observe({ threadId });

    const status = await omLow.getStatus({ threadId });
    expect(status.shouldReflect).toBe(true);
  });

  it('should return threshold based on dynamic calculation', async () => {
    const status = await om.getStatus({ threadId });
    expect(status.threshold).toBeGreaterThan(0);
    expect(typeof status.threshold).toBe('number');
  });
});

// =============================================================================
// observe()
// =============================================================================

describe('observe()', () => {
  let storage: InMemoryMemory;
  let om: ObservationalMemory;
  const threadId = 'observe-thread';

  beforeEach(() => {
    storage = createInMemoryStorage();
    om = createOM(storage);
  });

  describe('with provided messages', () => {
    it('should observe when messages exceed threshold', async () => {
      const messages = createBulkMessages(10, threadId);
      const result = await om.observe({ threadId, messages });

      expect(result.observed).toBe(true);
      expect(result.record.activeObservations).toContain('User discussed');
      expect(result.record.lastObservedAt).toBeDefined();
    });

    it('should persist schema-less inline extracted values and call hooks', async () => {
      const onExtracted = vi.fn(({ current }) => current);
      const userInfo = new Extractor({
        name: 'User info',
        instructions: 'Information about the user: name/location/work/etc',
        includePreviousExtraction: false,
        onExtracted,
      });
      const extractOm = createOM(storage, {
        observationExtract: [userInfo],
        observerModel: createMockObserverModel(
          `<observations>
* 🔴 User said their name is Tyler.
</observations>
<user-info>
name: Tyler
</user-info>`,
        ),
      });

      await storage.saveThread({
        thread: {
          id: threadId,
          resourceId: 'observe-resource',
          title: 'Observe thread',
          metadata: {},
          createdAt: new Date(),
          updatedAt: new Date(),
        },
      });
      const messages = createBulkMessages(10, threadId);
      await storage.saveMessages({ messages });
      const result = await extractOm.observe({ threadId });

      expect(result.observed).toBe(true);
      expect(onExtracted).toHaveBeenCalledWith(
        expect.objectContaining({
          source: 'observer',
          threadId,
          current: 'name: Tyler',
        }),
      );
      const thread = await storage.getThreadById({ threadId });
      expect(getThreadOMMetadata(thread?.metadata)?.extracted).toMatchObject({ 'user-info': 'name: Tyler' });
    });

    it('should skip when messages are below threshold', async () => {
      const messages = [createTestMessage('short')];
      const result = await om.observe({ threadId, messages });

      expect(result.observed).toBe(false);
      expect(result.record.activeObservations).toBeFalsy();
    });

    it('should filter already-observed messages on second call', async () => {
      const messages = createBulkMessages(10, threadId);

      const first = await om.observe({ threadId, messages });
      expect(first.observed).toBe(true);

      // Same messages — all already observed
      const second = await om.observe({ threadId, messages });
      expect(second.observed).toBe(false);
    });

    it('should observe new messages added after first observation', async () => {
      const messages1 = createBulkMessages(10, threadId);
      await om.observe({ threadId, messages: messages1 });

      // New messages with later timestamps
      const messages2 = createBulkMessages(10, threadId, Date.now() + 100_000).map((m, i) => ({
        ...m,
        id: `${threadId}-new-${i}`,
      }));

      const result = await om.observe({ threadId, messages: [...messages1, ...messages2] });
      expect(result.observed).toBe(true);
    });
  });

  describe('loading from storage (no messages provided)', () => {
    it('should load messages from storage and observe', async () => {
      await storage.saveMessages({ messages: createBulkMessages(10, threadId) });

      const result = await om.observe({ threadId });

      expect(result.observed).toBe(true);
      expect(result.record.activeObservations).toBeTruthy();
    });

    it('should skip when storage has no messages', async () => {
      const result = await om.observe({ threadId });

      expect(result.observed).toBe(false);
    });

    it('should skip when storage messages are below threshold', async () => {
      await storage.saveMessages({ messages: [{ ...createTestMessage('Hello'), threadId }] });

      const result = await om.observe({ threadId });
      expect(result.observed).toBe(false);
    });

    it('should only load unobserved messages from storage on second call', async () => {
      await storage.saveMessages({ messages: createBulkMessages(10, threadId) });

      const first = await om.observe({ threadId });
      expect(first.observed).toBe(true);

      // No new messages in storage — should skip
      const second = await om.observe({ threadId });
      expect(second.observed).toBe(false);
    });

    it('should observe new messages added to storage after first observation', async () => {
      await storage.saveMessages({ messages: createBulkMessages(10, threadId) });
      await om.observe({ threadId });

      // Add more messages
      const newMsgs = createBulkMessages(10, threadId, Date.now() + 100_000).map((m, i) => ({
        ...m,
        id: `${threadId}-new-${i}`,
      }));
      await storage.saveMessages({ messages: newMsgs });

      const result = await om.observe({ threadId });
      expect(result.observed).toBe(true);
    });
  });

  describe('hooks', () => {
    it('should call all lifecycle hooks when observation triggers', async () => {
      const messages = createBulkMessages(10, threadId);
      const hooks = {
        onObservationStart: vi.fn(),
        onObservationEnd: vi.fn(),
      };

      await om.observe({ threadId, messages, hooks });

      expect(hooks.onObservationStart).toHaveBeenCalledOnce();
      expect(hooks.onObservationEnd).toHaveBeenCalledOnce();
      expect(hooks.onObservationEnd).toHaveBeenCalledWith({
        usage: expect.objectContaining({ inputTokens: expect.any(Number), outputTokens: expect.any(Number) }),
      });
    });

    it('awaits config hooks and gates the observer when hookExecution is await', async () => {
      const observerModel = createMockObserverModel();
      const doGenerate = vi.spyOn(observerModel, 'doGenerate');
      const doStream = vi.spyOn(observerModel, 'doStream');
      const hookError = new Error('start hook failed');
      const onObservationEnd = vi.fn();
      const awaitedOm = createOM(storage, {
        observerModel,
        hookExecution: 'await',
        hooks: {
          onObservationStart: async () => {
            await Promise.resolve();
            throw hookError;
          },
          onObservationEnd,
        },
      });

      await expect(awaitedOm.observe({ threadId, messages: createBulkMessages(10, threadId) })).rejects.toBe(hookError);

      expect(doGenerate).not.toHaveBeenCalled();
      expect(doStream).not.toHaveBeenCalled();
      expect(onObservationEnd).toHaveBeenCalledOnce();
      expect(onObservationEnd).toHaveBeenCalledWith(
        expect.objectContaining({ usage: undefined, error: hookError, threadId, trigger: 'manual' }),
      );
    });

    it('rejects an awaited end-hook failure after the observation completes', async () => {
      const hookError = new Error('end hook failed');
      const awaitedOm = createOM(storage, {
        hookExecution: 'await',
        hooks: {
          onObservationEnd: async () => {
            await Promise.resolve();
            throw hookError;
          },
        },
      });

      await expect(awaitedOm.observe({ threadId, messages: createBulkMessages(10, threadId) })).rejects.toBe(hookError);

      const record = await awaitedOm.getObservations(threadId);
      expect(record).toContain('User discussed various topics');
    });

    it('releases the observation lock before invoking an awaited end hook', async () => {
      const messages = createBulkMessages(10, threadId);
      let awaitedOm: ObservationalMemory;
      const reentrantObserve = vi.fn(async () => {
        await awaitedOm.observe({ threadId, messages });
      });
      awaitedOm = createOM(storage, {
        hookExecution: 'await',
        hooks: { onObservationEnd: reentrantObserve },
      });

      await awaitedOm.observe({ threadId, messages });

      expect(reentrantObserve).toHaveBeenCalledOnce();
    });

    it('keeps config hook promises non-blocking by default', async () => {
      const onObservationEnd = vi.fn();
      const nonBlockingOm = createOM(storage, {
        hooks: {
          onObservationStart: async () => {
            await Promise.resolve();
            throw new Error('ignored hook failure');
          },
          onObservationEnd,
        },
      });

      await expect(
        nonBlockingOm.observe({ threadId, messages: createBulkMessages(10, threadId) }),
      ).resolves.toMatchObject({
        observed: true,
      });
      expect(onObservationEnd).toHaveBeenCalledOnce();
    });

    it('should not call hooks when below threshold', async () => {
      const hooks = {
        onObservationStart: vi.fn(),
        onObservationEnd: vi.fn(),
      };

      await om.observe({ threadId, messages: [createTestMessage('Hi')], hooks });

      expect(hooks.onObservationStart).not.toHaveBeenCalled();
      expect(hooks.onObservationEnd).not.toHaveBeenCalled();
    });

    it('should call onObservationEnd even if observer fails', async () => {
      const failingModel = new MockLanguageModelV2({
        doGenerate: async () => {
          throw new Error('Observer failed');
        },
        doStream: async () => {
          throw new Error('Observer failed');
        },
      });
      const failOm = createOM(storage, { observerModel: failingModel });

      const hooks = {
        onObservationStart: vi.fn(),
        onObservationEnd: vi.fn(),
      };

      // Sync observation propagates observer errors; hooks still run in finally.
      await expect(
        failOm.observe({
          threadId,
          messages: createBulkMessages(10, threadId),
          hooks,
        }),
      ).rejects.toThrow(/Observer failed/);

      expect(hooks.onObservationStart).toHaveBeenCalledOnce();
      expect(hooks.onObservationEnd).toHaveBeenCalledOnce();
      // Observer failed before producing usage, so usage should be undefined and error should be present
      expect(hooks.onObservationEnd).toHaveBeenCalledWith({ usage: undefined, error: expect.any(Error) });
      expect(hooks.onObservationEnd.mock.calls[0]![0].error.message).toMatch(/Observer failed/);
    });

    it('reports the swallowed failure to onObservationEnd under failurePolicy continue', async () => {
      const failingModel = new MockLanguageModelV2({
        doGenerate: async () => {
          throw new TypeError('fetch failed');
        },
        doStream: async () => {
          throw new TypeError('fetch failed');
        },
      });
      const continueOm = createOM(storage, {
        observerModel: failingModel,
        observationMaxRetries: 0,
        observationFailurePolicy: 'continue',
      });

      const hooks = {
        onObservationStart: vi.fn(),
        onObservationEnd: vi.fn(),
      };

      const result = await continueOm.observe({ threadId, messages: createBulkMessages(10, threadId), hooks });

      expect(result.observed).toBe(false);
      expect(hooks.onObservationEnd).toHaveBeenCalledOnce();
      const endArgs = hooks.onObservationEnd.mock.calls[0]![0] as { error?: Error };
      expect(endArgs.error).toBeInstanceOf(Error);
      expect(endArgs.error?.message).toMatch(/fetch failed/);
    });

    it('gates reflection and pairs the end hook when an awaited reflection start hook fails', async () => {
      const reflectorModel = createMockReflectorModel();
      const doGenerate = vi.spyOn(reflectorModel, 'doGenerate');
      const doStream = vi.spyOn(reflectorModel, 'doStream');
      const hookError = new Error('reflection start hook failed');
      const onReflectionEnd = vi.fn();
      const omReflect = createOM(storage, {
        observationTokens: 5,
        reflectorModel,
        hookExecution: 'await',
        hooks: {
          onReflectionStart: async () => {
            await Promise.resolve();
            throw hookError;
          },
          onReflectionEnd,
        },
      });

      await expect(omReflect.observe({ threadId, messages: createBulkMessages(10, threadId) })).rejects.toBe(hookError);

      expect(doGenerate).not.toHaveBeenCalled();
      expect(doStream).not.toHaveBeenCalled();
      expect(onReflectionEnd).toHaveBeenCalledOnce();
      expect(onReflectionEnd).toHaveBeenCalledWith(
        expect.objectContaining({ usage: undefined, error: hookError, threadId, trigger: 'manual' }),
      );
    });

    it('cleans up reflection state before invoking an awaited end hook', async () => {
      let omReflect: ObservationalMemory;
      let nestedResult: Awaited<ReturnType<ObservationalMemory['reflect']>> | undefined;
      let reentered = false;
      const onReflectionEnd = vi.fn(async () => {
        if (reentered) return;
        reentered = true;
        nestedResult = await omReflect.reflect(threadId);
      });
      omReflect = createOM(storage, {
        observationTokens: 5,
        hookExecution: 'await',
        hooks: { onReflectionEnd },
      });

      await omReflect.observe({ threadId, messages: createBulkMessages(10, threadId) });

      expect(nestedResult?.reflected).toBe(true);
      expect(onReflectionEnd).toHaveBeenCalledTimes(2);
    });

    it('should call reflection hooks when reflection triggers', async () => {
      // Very low reflection threshold
      const omReflect = createOM(storage, { observationTokens: 5 });
      const messages = createBulkMessages(10, threadId);

      const hooks = {
        onObservationStart: vi.fn(),
        onObservationEnd: vi.fn(),
        onReflectionStart: vi.fn(),
        onReflectionEnd: vi.fn(),
      };

      const result = await omReflect.observe({ threadId, messages, hooks });

      expect(result.observed).toBe(true);
      // Reflection should have triggered due to low threshold
      if (result.reflected) {
        expect(hooks.onReflectionStart).toHaveBeenCalled();
        expect(hooks.onReflectionEnd).toHaveBeenCalled();
        expect(hooks.onReflectionEnd).toHaveBeenCalledWith({
          usage: expect.objectContaining({ inputTokens: expect.any(Number), outputTokens: expect.any(Number) }),
        });
      }
    });

    it('should pass providerMetadata from the observer model result to onObservationEnd', async () => {
      // The AI Gateway exposes per-call economics under providerMetadata.gateway
      // (cost, generationId). Stub it on the observer model's finish/getFullOutput
      // path — the exact path `usage` travels — and assert it reaches the hook.
      const gatewayMetadata = { gateway: { cost: 0.0123, generationId: 'gen-obs-xyz' } };
      const omWithMetadata = createOM(storage, {
        observerModel: createMockObserverModel(undefined, gatewayMetadata),
      });
      const messages = createBulkMessages(10, threadId);
      const hooks = {
        onObservationStart: vi.fn(),
        onObservationEnd: vi.fn(),
      };

      await omWithMetadata.observe({ threadId, messages, hooks });

      expect(hooks.onObservationEnd).toHaveBeenCalledOnce();
      expect(hooks.onObservationEnd).toHaveBeenCalledWith(
        expect.objectContaining({
          usage: expect.objectContaining({ inputTokens: expect.any(Number), outputTokens: expect.any(Number) }),
          providerMetadata: gatewayMetadata,
        }),
      );
    });

    it('should leave providerMetadata absent when the observer model does not emit it', async () => {
      // Provider-agnostic + zero breaking change: when the model omits providerMetadata,
      // the hook result must not invent one.
      const messages = createBulkMessages(10, threadId);
      const hooks = {
        onObservationStart: vi.fn(),
        onObservationEnd: vi.fn(),
      };

      await om.observe({ threadId, messages, hooks });

      expect(hooks.onObservationEnd).toHaveBeenCalledOnce();
      // Absent, not present-with-undefined: the live hook-fire sites conditionally
      // spread providerMetadata, so the key is omitted entirely when none is emitted.
      expect(hooks.onObservationEnd.mock.calls[0]![0]).not.toHaveProperty('providerMetadata');
    });

    it('should pass providerMetadata from the reflector model result to onReflectionEnd', async () => {
      // Very low reflection threshold so reflection fires; stub gateway economics on
      // the reflector model so we can assert it reaches onReflectionEnd.
      const gatewayMetadata = { gateway: { cost: 0.0456, generationId: 'gen-ref-xyz' } };
      const omReflect = createOM(storage, {
        observationTokens: 5,
        reflectorModel: createMockReflectorModel(undefined, gatewayMetadata),
      });
      const messages = createBulkMessages(10, threadId);
      const hooks = {
        onObservationStart: vi.fn(),
        onObservationEnd: vi.fn(),
        onReflectionStart: vi.fn(),
        onReflectionEnd: vi.fn(),
      };

      const result = await omReflect.observe({ threadId, messages, hooks });

      expect(result.observed).toBe(true);
      expect(result.reflected).toBe(true);
      expect(hooks.onReflectionEnd).toHaveBeenCalled();
      expect(hooks.onReflectionEnd).toHaveBeenCalledWith(
        expect.objectContaining({
          usage: expect.objectContaining({ inputTokens: expect.any(Number), outputTokens: expect.any(Number) }),
          providerMetadata: gatewayMetadata,
        }),
      );
    });

    it('should pass providerMetadata to onObservationEnd through the batched resource-scoped path', async () => {
      // Resource scope routes through callMultiThread() + the lastBatchProviderMetadata
      // accumulator — a different code path from the single-thread observer above.
      const gatewayMetadata = { gateway: { cost: 0.0321, generationId: 'gen-res-xyz' } };
      const resourceId = 'res-pm';
      await storage.saveThread({
        thread: { id: threadId, resourceId, title: 'pm', metadata: {}, createdAt: new Date(), updatedAt: new Date() },
      });
      const omResource = createOM(storage, {
        scope: 'resource',
        observerModel: createMockObserverModel(
          `<observations>\n<thread id="${threadId}">\n* User discussed various topics in the conversation\n</thread>\n</observations>`,
          gatewayMetadata,
        ),
      });
      const messages = createBulkMessages(10, threadId);
      const hooks = {
        onObservationStart: vi.fn(),
        onObservationEnd: vi.fn(),
      };

      await omResource.observe({ threadId, resourceId, messages, hooks });

      expect(hooks.onObservationEnd).toHaveBeenCalledOnce();
      expect(hooks.onObservationEnd).toHaveBeenCalledWith(
        expect.objectContaining({ providerMetadata: gatewayMetadata }),
      );
    });
  });

  describe('transform hooks', () => {
    /** Serialize every prompt the mock model received so we can assert on its contents. */
    function capturePrompts(model: MockLanguageModelV2) {
      const doGenerate = vi.spyOn(model, 'doGenerate');
      const doStream = vi.spyOn(model, 'doStream');
      return () => JSON.stringify([...doGenerate.mock.calls, ...doStream.mock.calls].map(call => call[0]?.prompt));
    }

    it('beforeObservation receives the unobserved messages with context and can filter them', async () => {
      const observerModel = createMockObserverModel();
      const prompts = capturePrompts(observerModel);
      const beforeObservation = vi.fn(({ messages }: { messages: MastraDBMessage[] }) => ({
        messages: messages.filter(m => !JSON.stringify(m.content).includes('SECRET')),
      }));
      const transformOm = createOM(storage, { observerModel, hooks: { beforeObservation } });
      const messages = createBulkMessages(10, threadId);
      messages.push({ ...createTestMessage('my password is SECRET-TOKEN', 'user', `${threadId}-secret`), threadId });

      await transformOm.observe({ threadId, resourceId: 'res-1', messages });

      expect(beforeObservation).toHaveBeenCalledOnce();
      // The hook gets the messages, without OM's stored token counts.
      expect(beforeObservation).toHaveBeenCalledWith(
        expect.objectContaining({
          threadId,
          resourceId: 'res-1',
          trigger: 'manual',
          messages: messages.map(m =>
            expect.objectContaining({ id: m.id, content: expect.objectContaining({ format: m.content.format }) }),
          ),
        }),
      );
      const received = beforeObservation.mock.calls[0]![0].messages;
      const withoutMetadata = (list: MastraDBMessage[]) =>
        list.map(m => m.content.parts.map(({ providerMetadata: _, ...part }: any) => part));
      expect(withoutMetadata(received)).toEqual(withoutMetadata(messages));
      expect(prompts()).toContain('Message 0');
      expect(prompts()).not.toContain('SECRET-TOKEN');
      // Filtered messages are still marked as observed.
      const record = await transformOm.getRecord(threadId);
      expect(record?.observedMessageIds).toContain(`${threadId}-secret`);
    });

    it('beforeObservation returning nothing passes messages through unchanged', async () => {
      const observerModel = createMockObserverModel();
      const prompts = capturePrompts(observerModel);
      const transformOm = createOM(storage, { observerModel, hooks: { beforeObservation: vi.fn() } });

      const result = await transformOm.observe({ threadId, messages: createBulkMessages(10, threadId) });

      expect(result.observed).toBe(true);
      expect(prompts()).toContain('Message 9');
    });

    it('beforeObservation returning no messages skips the observer model call', async () => {
      const observerModel = createMockObserverModel();
      const prompts = capturePrompts(observerModel);
      const onObservationEnd = vi.fn();
      const transformOm = createOM(storage, {
        observerModel,
        hooks: { beforeObservation: () => ({ messages: [] }), onObservationEnd },
      });
      const messages = createBulkMessages(10, threadId);

      const result = await transformOm.observe({ threadId, messages });

      expect(result.observed).toBe(true);
      expect(prompts()).toBe('[]');
      expect(onObservationEnd).toHaveBeenCalledOnce();
      const record = await transformOm.getRecord(threadId);
      expect(record?.observedMessageIds).toContain(messages[0]!.id);
    });

    it('skillResultRedactor keeps skill results out of the observer prompt end-to-end', async () => {
      const observerModel = createMockObserverModel();
      const prompts = capturePrompts(observerModel);
      const transformOm = createOM(storage, { observerModel, hooks: { beforeObservation: skillResultRedactor() } });
      const messages = createBulkMessages(10, threadId);
      // Build the skill message the way the pipeline persists it: the call
      // streams first, the result then merges into it, leaving a single
      // terminal `state: 'result'` part carrying the arguments. A hand-written
      // call part + result part pair never reaches persistence, and the
      // Observer reads the `Tool Call` line off the terminal part.
      const skillMessage = createPersistedSkillMessage(`${threadId}-skill`, threadId);
      // Guard the fixture itself: if the call and result did not collapse, the
      // test would pass without exercising the shape production persists.
      const skillParts = skillMessage.content.parts as Array<{ toolInvocation?: { state?: string } }>;
      expect(skillParts).toHaveLength(1);
      expect(skillParts[0]!.toolInvocation?.state).toBe('result');
      messages.push(skillMessage);

      await transformOm.observe({ threadId, resourceId: 'res-1', messages });

      expect(prompts()).toContain('Message 0');
      expect(prompts()).toContain('Tool Call skill');
      expect(prompts()).not.toContain('SECRET_SKILL_INSTRUCTIONS');
      // Filtered messages are still marked as observed.
      const record = await transformOm.getRecord(threadId);
      expect(record?.observedMessageIds).toContain(`${threadId}-skill`);
    });

    it('afterObservation can replace the observation text before it is persisted', async () => {
      const afterObservation = vi.fn(async ({ observations }: { observations: string }) => ({
        observations: observations.replace('User discussed various topics', 'REWRITTEN BY HOOK'),
      }));
      const transformOm = createOM(storage, { hooks: { afterObservation } });

      await transformOm.observe({ threadId, messages: createBulkMessages(10, threadId) });

      expect(afterObservation).toHaveBeenCalledOnce();
      expect(afterObservation).toHaveBeenCalledWith(
        expect.objectContaining({
          threadId,
          trigger: 'manual',
          observations: expect.stringContaining('User discussed various topics'),
        }),
      );
      const stored = await transformOm.getObservations(threadId);
      expect(stored).toContain('REWRITTEN BY HOOK');
      expect(stored).not.toContain('User discussed various topics');
    });

    it('a throwing transform hook fails the cycle without persisting observations', async () => {
      const hookError = new Error('redaction failed');
      const onObservationEnd = vi.fn();
      const transformOm = createOM(storage, {
        hooks: {
          afterObservation: async () => {
            throw hookError;
          },
          onObservationEnd,
        },
      });

      await expect(transformOm.observe({ threadId, messages: createBulkMessages(10, threadId) })).rejects.toBe(
        hookError,
      );

      expect(onObservationEnd).toHaveBeenCalledWith(expect.objectContaining({ error: hookError }));
      expect(await transformOm.getObservations(threadId)).toBeFalsy();
    });

    it('fires transform hooks on the async-buffer path with trigger async-buffer', async () => {
      const beforeObservation = vi.fn();
      const afterObservation = vi.fn(() => ({ observations: '* buffered and rewritten' }));
      const transformOm = createOM(storage, {
        messageTokens: 500,
        bufferTokens: 0.2,
        hooks: { beforeObservation, afterObservation },
      });
      await storage.saveMessages({ messages: createBulkMessages(5, threadId) });

      const result = await transformOm.buffer({ threadId });
      expect(result.buffered).toBe(true);
      await transformOm.waitForBuffering(threadId, undefined, 5000);

      expect(beforeObservation).toHaveBeenCalledWith(expect.objectContaining({ threadId, trigger: 'async-buffer' }));
      expect(afterObservation).toHaveBeenCalledWith(expect.objectContaining({ threadId, trigger: 'async-buffer' }));
      const status = await transformOm.getStatus({ threadId });
      expect(status.record?.bufferedObservationChunks?.[0]?.observations).toContain('buffered and rewritten');
    });

    it('advances resource-scoped cursors when every thread is filtered to an empty replacement array', async () => {
      const resourceId = 'filtered-resource';
      const ids = [threadId, `${threadId}-filtered`];
      const messages = ids.flatMap(id => createBulkMessages(10, id).map(message => ({ ...message, resourceId })));
      for (const id of ids) {
        await storage.saveThread({
          thread: { id, resourceId, title: id, metadata: {}, createdAt: new Date(), updatedAt: new Date() },
        });
      }
      await storage.saveMessages({ messages });
      const beforeObservation = vi.fn(() => ({ messages: [] }));
      const observerModel = createMockObserverModel();
      const prompts = capturePrompts(observerModel);
      const resourceOm = createOM(storage, {
        scope: 'resource',
        messageTokens: 600,
        observerModel,
        hooks: { beforeObservation },
      });
      const record = await resourceOm.getOrCreateRecord(threadId, resourceId);
      await storage.setPendingMessageTokens(record.id, 600);
      const result = await resourceOm.observe({
        threadId,
        resourceId,
        messages: messages.filter(m => m.threadId === threadId),
      });
      expect(result.observed).toBe(true);
      expect(beforeObservation).toHaveBeenCalledTimes(2);
      expect(prompts()).toBe('[]');
      // The first read of a never-observed resource is bounded to the newest window, so older
      // rows in the other thread may be skipped; the current turn and each thread's tail are covered.
      const covered = [
        ...messages.filter(message => message.threadId === threadId),
        ...ids.map(id => messages.filter(message => message.threadId === id).at(-1)!),
      ].map(message => message.id);
      expect(result.record.observedMessageIds).toEqual(expect.arrayContaining(covered));
      for (const id of ids) {
        const thread = await storage.getThreadById({ threadId: id });
        const lastMessage = messages.filter(message => message.threadId === id).at(-1)!;
        expect(getThreadOMMetadata(thread?.metadata)?.lastObservedAt).toBe(lastMessage.createdAt.toISOString());
      }
      beforeObservation.mockClear();
      const next = await resourceOm.observe({ threadId, resourceId });
      expect(next.observed).toBe(false);
      expect(beforeObservation).not.toHaveBeenCalled();
    });

    it('fires transform hooks per thread on the resource-scoped multi-thread path', async () => {
      const resourceId = 'res-transform';
      const otherThreadId = `${threadId}-other`;
      for (const id of [threadId, otherThreadId]) {
        await storage.saveThread({
          thread: { id, resourceId, title: id, metadata: {}, createdAt: new Date(), updatedAt: new Date() },
        });
      }
      const beforeObservation = vi.fn();
      const afterObservation = vi.fn(({ threadId: id }: { threadId?: string }) => ({
        observations: `* rewritten for ${id}`,
      }));
      const observerModel = createMockObserverModel(
        `<observations>\n<thread id="${threadId}">\n* First thread\n</thread>\n<thread id="${otherThreadId}">\n* Second thread\n</thread>\n</observations>`,
      );
      // Each thread alone (~430 tokens) is below the threshold, so the
      // strategy batches both into a single multi-thread observer call.
      // Pending tokens on the record make observe()'s pre-check pass.
      const resourceOm = createOM(storage, {
        scope: 'resource',
        messageTokens: 600,
        observerModel,
        hooks: { beforeObservation, afterObservation },
      });
      const currentThreadMessages = createBulkMessages(10, threadId).map(m => ({ ...m, resourceId }));
      await storage.saveMessages({
        messages: [...currentThreadMessages, ...createBulkMessages(10, otherThreadId).map(m => ({ ...m, resourceId }))],
      });
      const record = await resourceOm.getOrCreateRecord(threadId, resourceId);
      await resourceOm.getStorage().setPendingMessageTokens(record.id, 600);

      const result = await resourceOm.observe({ threadId, resourceId, messages: currentThreadMessages });

      expect(result.observed).toBe(true);
      const beforeThreadIds = beforeObservation.mock.calls.map(call => (call[0] as { threadId?: string }).threadId);
      expect(beforeThreadIds.sort()).toEqual([threadId, otherThreadId].sort());
      expect(beforeObservation).toHaveBeenCalledWith(expect.objectContaining({ resourceId, trigger: 'manual' }));
      const afterThreadIds = afterObservation.mock.calls.map(call => (call[0] as { threadId?: string }).threadId);
      expect(afterThreadIds.sort()).toEqual([threadId, otherThreadId].sort());
      expect(result.record.activeObservations).toContain(`rewritten for ${threadId}`);
      expect(result.record.activeObservations).toContain(`rewritten for ${otherThreadId}`);
    });
  });

  describe('reflected flag', () => {
    it('should return reflected=true when observation triggers reflection', async () => {
      // Very low reflection threshold to force reflection
      const omReflect = createOM(storage, { observationTokens: 5 });
      const messages = createBulkMessages(10, threadId);

      const result = await omReflect.observe({ threadId, messages });

      expect(result.observed).toBe(true);
      expect(result.reflected).toBe(true);
      expect(result.record.generationCount).toBeGreaterThan(0);
    });

    it('should return reflected=false when reflection threshold is not reached', async () => {
      const messages = createBulkMessages(10, threadId);
      const result = await om.observe({ threadId, messages });

      expect(result.observed).toBe(true);
      expect(result.reflected).toBe(false);
    });
  });

  describe('resource scope', () => {
    const resourceId = 'res-1';

    it('should observe in resource scope with provided messages', async () => {
      await storage.saveThread({
        thread: { id: threadId, resourceId, title: 'Test', metadata: {}, createdAt: new Date(), updatedAt: new Date() },
      });

      const resourceOm = createOM(storage, {
        scope: 'resource',
        observerModel: createMockObserverModel(
          `<observations>\n<thread id="${threadId}">\n* Observed from resource scope\n<current-task>\n- Primary: Testing\n</current-task>\n<suggested-response>\nContinue\n</suggested-response>\n</thread>\n</observations>`,
        ),
      });

      const messages = createBulkMessages(10, threadId);
      const result = await resourceOm.observe({ threadId, resourceId, messages });

      expect(result.observed).toBe(true);
      expect(result.record.activeObservations).toBeTruthy();
    });

    it('should observe in resource scope loading from storage', async () => {
      await storage.saveThread({
        thread: { id: threadId, resourceId, title: 'Test', metadata: {}, createdAt: new Date(), updatedAt: new Date() },
      });

      const resourceOm = createOM(storage, {
        scope: 'resource',
        observerModel: createMockObserverModel(
          `<observations>\n<thread id="${threadId}">\n* Observed from resource scope storage\n<current-task>\n- Primary: Testing\n</current-task>\n<suggested-response>\nContinue\n</suggested-response>\n</thread>\n</observations>`,
        ),
      });

      // Messages must have resourceId for listMessagesByResourceId to find them
      const messages = createBulkMessages(10, threadId).map(m => ({ ...m, resourceId }));
      await storage.saveMessages({ messages });
      const result = await resourceOm.observe({ threadId, resourceId });

      expect(result.observed).toBe(true);
      expect(result.record.activeObservations).toBeTruthy();
    });
  });
});

// =============================================================================
// buffer()
// =============================================================================

describe('buffer()', () => {
  let storage: InMemoryMemory;
  const threadId = 'buffer-thread';

  beforeEach(() => {
    storage = createInMemoryStorage();
  });

  it('should return buffered=false when async buffering is disabled', async () => {
    const om = createOM(storage, { bufferTokens: false });
    await storage.saveMessages({ messages: createBulkMessages(5, threadId) });

    const result = await om.buffer({ threadId });
    expect(result.buffered).toBe(false);
  });

  it('should create buffered chunk when enabled and messages exist', async () => {
    const om = createOM(storage, { messageTokens: 500, bufferTokens: 0.2 });
    await storage.saveMessages({ messages: createBulkMessages(5, threadId) });

    const result = await om.buffer({ threadId });
    expect(result.buffered).toBe(true);
    expect(result.record).toBeTruthy();
  });

  it('preserves extraction fields on buffered chunks', async () => {
    const extractor = new Extractor({
      name: 'Priority',
      instructions: 'Extract the priority.',
    });
    const om = createOM(storage, {
      messageTokens: 500,
      bufferTokens: 0.2,
      observerModel: createMockObserverModel(`<observations>
* User asked for urgent help
</observations>
<priority>high</priority>`),
      observationExtract: [extractor],
    });
    await storage.saveMessages({ messages: createBulkMessages(5, threadId) });

    const result = await om.buffer({ threadId });
    expect(result.buffered).toBe(true);
    await om.waitForBuffering(threadId, undefined, 5000);

    const status = await om.getStatus({ threadId });
    const chunk = status.record?.bufferedObservationChunks?.[0];
    expect(chunk?.extractedValues).toEqual({ priority: 'high' });
  });

  it('should use provided messages instead of loading from storage', async () => {
    const om = createOM(storage, { messageTokens: 500, bufferTokens: 0.2 });
    const messages = createBulkMessages(5, threadId);

    const result = await om.buffer({ threadId, messages });
    expect(result.buffered).toBe(true);
  });

  it('retries a transient database connection timeout while persisting buffered observations', async () => {
    const om = createOM(storage, { messageTokens: 500, bufferTokens: 0.2 });
    const messages = createBulkMessages(5, threadId);
    const updateBufferedObservations = storage.appendBufferedObservations.bind(storage);
    const updateSpy = vi.spyOn(storage, 'appendBufferedObservations').mockImplementationOnce(async input => {
      await updateBufferedObservations(input);
      throw new Error('Connection terminated due to connection timeout');
    });

    const result = await om.buffer({ threadId, messages });
    expect(result.buffered).toBe(true);
    await om.waitForBuffering(threadId, undefined, 5000);

    expect(updateSpy).toHaveBeenCalledTimes(2);
    const status = await om.getStatus({ threadId });
    expect(status.bufferedChunkCount).toBe(1);
  });

  it.each([true, false])('handles transient=%s indexing errors without regenerating observations', async transient => {
    const resourceId = 'indexing-resource';
    const error = new Error(transient ? 'Connection terminated due to connection timeout' : 'Invalid vector dimension');
    const onIndexObservations = vi.fn().mockRejectedValueOnce(error).mockResolvedValue(undefined);
    const model = createMockObserverModel();
    const observe = vi.spyOn(model, 'doStream');
    const persist = vi.spyOn(storage, 'appendBufferedObservations');
    const om = new ObservationalMemory({
      storage,
      scope: 'thread',
      retrieval: { vector: true },
      onIndexObservations,
      observation: { model, messageTokens: 500, bufferTokens: 0.2 },
      reflection: { model: createMockReflectorModel(), observationTokens: 10000 },
    });
    await storage.saveThread({
      thread: {
        id: threadId,
        resourceId,
        title: 'Indexing',
        metadata: {},
        createdAt: new Date(),
        updatedAt: new Date(),
      },
    });
    await storage.saveMessages({
      messages: createBulkMessages(5, threadId).map(message => ({ ...message, resourceId })),
    });

    await om.buffer({ threadId, resourceId });
    await om.waitForBuffering(threadId, resourceId, 5000);

    expect(onIndexObservations).toHaveBeenCalledTimes(transient ? 2 : 1);
    expect(observe).toHaveBeenCalledTimes(1);
    expect(persist).toHaveBeenCalledTimes(1);
    const status = await om.getStatus({ threadId, resourceId });
    expect(status.bufferedChunkCount).toBe(1);
    expect(status.record?.isBufferingObservation).toBe(false);
    const stored = await storage.listMessages({ threadId, perPage: false });
    const markerTypes = stored.messages.flatMap(message => message.content.parts.map(part => part.type));
    // The end marker is emitted once the chunk is stored, before indexing runs; an indexing
    // failure after that doesn't fail the cycle, so there is no failed marker either way.
    expect(markerTypes.includes('data-om-buffering-failed')).toBe(false);
    expect(markerTypes.includes('data-om-buffering-end')).toBe(true);
  });

  it('should not buffer when no unobserved messages exist', async () => {
    const om = createOM(storage, { messageTokens: 500, bufferTokens: 0.2 });
    // No messages in storage

    const result = await om.buffer({ threadId });
    expect(result.buffered).toBe(false);
  });

  it('should create multiple chunks on successive calls with new messages', async () => {
    const om = createOM(storage, { messageTokens: 5000, bufferTokens: 0.1 });
    await storage.saveMessages({ messages: createBulkMessages(5, threadId) });
    const r1 = await om.buffer({ threadId });

    // Add more messages for second buffer
    const newMsgs = createBulkMessages(5, threadId, Date.now() + 100_000).map((m, i) => ({
      ...m,
      id: `${threadId}-new-${i}`,
    }));
    await storage.saveMessages({ messages: newMsgs });
    const r2 = await om.buffer({ threadId });

    if (r1.buffered && r2.buffered) {
      const status = await om.getStatus({ threadId });
      expect(status.bufferedChunkCount).toBeGreaterThanOrEqual(2);
    }
  });

  it('preserves existing OM thread title when buffering only persists extracted values', async () => {
    const userInfo = new Extractor({ name: 'User info', instructions: 'Extract user info.' });
    const om = createOM(storage, {
      messageTokens: 500,
      bufferTokens: 0.2,
      observationExtract: [userInfo],
      observerModel: createMockObserverModel(
        `<observations>
* User said their name is Tyler.
</observations>
<user-info>
name: Tyler
</user-info>`,
      ),
    });
    await storage.saveThread({
      thread: {
        id: threadId,
        resourceId: 'buffer-resource',
        title: 'Existing thread title',
        metadata: setThreadOMMetadata({}, { threadTitle: 'Existing OM title' }),
        createdAt: new Date(),
        updatedAt: new Date(),
      },
    });
    await storage.saveMessages({ messages: createBulkMessages(5, threadId) });

    const result = await om.buffer({ threadId });

    expect(result.buffered).toBe(true);
    const thread = await storage.getThreadById({ threadId });
    expect(getThreadOMMetadata(thread?.metadata)).toMatchObject({
      threadTitle: 'Existing OM title',
      extracted: { 'user-info': 'name: Tyler' },
    });
  });

  it('should call beforeBuffer callback with candidate messages', async () => {
    const om = createOM(storage, { messageTokens: 500, bufferTokens: 0.2 });
    await storage.saveMessages({ messages: createBulkMessages(5, threadId) });

    const beforeBuffer = vi.fn(async () => {});
    await om.buffer({ threadId, beforeBuffer });

    expect(beforeBuffer).toHaveBeenCalled();
    const candidates = beforeBuffer.mock.calls[0]![0];
    expect(Array.isArray(candidates)).toBe(true);
    expect(candidates.length).toBeGreaterThan(0);
  });
});

// =============================================================================
// activate()
// =============================================================================

describe('activate()', () => {
  let storage: InMemoryMemory;
  const threadId = 'activate-thread';

  beforeEach(() => {
    storage = createInMemoryStorage();
  });

  it('should return activated=false when no buffered chunks exist', async () => {
    const om = createOM(storage);
    const result = await om.activate({ threadId });

    expect(result.activated).toBe(false);
  });

  it('should merge buffered chunks into active observations', async () => {
    const om = createOM(storage, { messageTokens: 500, bufferTokens: 0.2 });
    await storage.saveMessages({ messages: createBulkMessages(5, threadId) });

    const bufResult = await om.buffer({ threadId });
    expect(bufResult.buffered).toBe(true);

    const actResult = await om.activate({ threadId });
    expect(actResult.activated).toBe(true);
    expect(actResult.record.activeObservations).toBeTruthy();
  });

  it('should activate after the chunk-write wait times out and keep the chunk the hung op lands meanwhile', async () => {
    const om = createOM(storage, { messageTokens: 500, bufferTokens: 0.2 });
    await storage.saveMessages({ messages: createBulkMessages(5, threadId) });
    expect((await om.buffer({ threadId })).buffered).toBe(true);
    const before = (await storage.getObservationalMemory(threadId, null))!;
    const lateAt = new Date(getBufferedChunks(before).at(-1)!.lastObservedAt!.getTime() + 60_000);

    // A buffer op whose chunk write hangs past activate()'s wait, then lands while the
    // activation that gave up waiting is swapping.
    const releaseChunkWrite = BufferingCoordinator.trackChunkWrite(`obs:thread:${threadId}`);
    const originalSwap = storage.swapBufferedToActive.bind(storage);
    vi.spyOn(storage, 'swapBufferedToActive').mockImplementationOnce(async input => {
      await storage.updateBufferedObservations({
        id: input.id,
        chunk: {
          observations: '- late chunk',
          tokenCount: 5,
          messageIds: ['late-msg'],
          cycleId: 'late-cycle',
          messageTokens: 100,
          lastObservedAt: lateAt,
        },
      });
      return originalSwap(input);
    });
    vi.useFakeTimers();
    try {
      const activation = om.activate({ threadId });
      await vi.advanceTimersByTimeAsync(60_000);
      expect((await activation).activated).toBe(true);
    } finally {
      vi.useRealTimers();
      releaseChunkWrite();
    }

    // The late chunk is neither dropped by the swap nor activated ahead of its turn.
    const after = (await storage.getObservationalMemory(threadId, null))!;
    expect(getBufferedChunks(after).map(chunk => chunk.cycleId)).toContain('late-cycle');
    expect(after.activeObservations).not.toContain('- late chunk');
  });

  it('should return activatedMessageIds', async () => {
    const om = createOM(storage, { messageTokens: 500, bufferTokens: 0.2 });
    await storage.saveMessages({ messages: createBulkMessages(5, threadId) });

    await om.buffer({ threadId });
    const result = await om.activate({ threadId });

    if (result.activated) {
      expect(result.activatedMessageIds).toBeDefined();
      expect(Array.isArray(result.activatedMessageIds)).toBe(true);
    }
  });

  it('should clear buffered chunks after activation', async () => {
    const om = createOM(storage, { messageTokens: 500, bufferTokens: 0.2 });
    await storage.saveMessages({ messages: createBulkMessages(5, threadId) });

    await om.buffer({ threadId });
    await om.activate({ threadId });

    // After activation, buffered chunks should be cleared
    const status = await om.getStatus({ threadId });
    expect(status.canActivate).toBe(false);
    expect(status.bufferedChunkCount).toBe(0);
  });

  it('should be idempotent — second activate with no new buffers returns false', async () => {
    const om = createOM(storage, { messageTokens: 500, bufferTokens: 0.2 });
    await storage.saveMessages({ messages: createBulkMessages(5, threadId) });

    await om.buffer({ threadId });
    const first = await om.activate({ threadId });
    expect(first.activated).toBe(true);

    const second = await om.activate({ threadId });
    expect(second.activated).toBe(false);
  });

  describe('with activateAfterIdle', () => {
    it('activates buffered observations when the ttl has expired even below threshold', async () => {
      vi.useFakeTimers();
      try {
        const now = new Date('2026-04-14T12:00:00.000Z');
        vi.setSystemTime(now);

        const om = new ObservationalMemory({
          storage,
          scope: 'thread',
          activateAfterIdle: 300_000,
          observation: {
            model: createMockObserverModel(),
            messageTokens: 50_000,
            bufferTokens: 5_000,
          },
          reflection: {
            model: createMockReflectorModel(),
            observationTokens: 50_000,
          },
        });
        const staleAssistantPartTime = now.getTime() - 301_000;
        const messages: MastraDBMessage[] = [
          {
            ...createTestMessage('Earlier question', 'user', 'ttl-user-1', new Date(staleAssistantPartTime - 1000)),
            threadId,
          },
          {
            ...createTestMessage('Earlier answer', 'assistant', 'ttl-assistant-1', new Date(staleAssistantPartTime)),
            threadId,
            content: {
              format: 2,
              parts: [{ type: 'text', text: 'Earlier answer', createdAt: staleAssistantPartTime }],
            } as MastraMessageContentV2,
          },
          {
            ...createTestMessage('Latest user follow-up', 'user', 'ttl-user-2', now),
            threadId,
          },
        ];

        await storage.saveMessages({ messages });
        await om.buffer({ threadId, messages });

        const { record } = await om.getStatus({ threadId, messages });
        await storage.updateBufferedObservations({
          id: record!.id,
          chunk: {
            observations: '- Buffered observation',
            tokenCount: 80,
            messageIds: ['ttl-user-1', 'ttl-assistant-1'],
            cycleId: 'ttl-cycle-1',
            messageTokens: 200,
            lastObservedAt: new Date(staleAssistantPartTime),
          },
        });

        const result = await om.activate({ threadId, checkThreshold: true, messages });

        expect(result.activated).toBe(true);
      } finally {
        vi.useRealTimers();
      }
    });

    it('does not wait on an in-flight buffer op when the ttl triggers activation', async () => {
      vi.useFakeTimers();
      let releaseChunkWrite: (() => void) | undefined;
      try {
        const now = new Date('2026-04-14T12:00:00.000Z');
        vi.setSystemTime(now);
        const om = new ObservationalMemory({
          storage,
          scope: 'thread',
          activateAfterIdle: 300_000,
          observation: { model: createMockObserverModel(), messageTokens: 50_000, bufferTokens: 5_000 },
          reflection: { model: createMockReflectorModel(), observationTokens: 50_000 },
        });
        const staleTime = now.getTime() - 301_000;
        const messages: MastraDBMessage[] = [
          { ...createTestMessage('Earlier question', 'user', 'ttl-wait-user-1', new Date(staleTime - 1000)), threadId },
          {
            ...createTestMessage('Earlier answer', 'assistant', 'ttl-wait-assistant-1', new Date(staleTime)),
            threadId,
            content: {
              format: 2,
              parts: [{ type: 'text', text: 'Earlier answer', createdAt: staleTime }],
            } as MastraMessageContentV2,
          },
          { ...createTestMessage('Latest user follow-up', 'user', 'ttl-wait-user-2', now), threadId },
        ];
        await storage.saveMessages({ messages });
        const record = await om.getOrCreateRecord(threadId);
        await storage.updateBufferedObservations({
          id: record.id,
          chunk: {
            observations: '- Buffered observation',
            tokenCount: 80,
            messageIds: ['ttl-wait-user-1', 'ttl-wait-assistant-1'],
            cycleId: 'ttl-wait-cycle-1',
            messageTokens: 200,
            lastObservedAt: new Date(staleTime + 1),
          },
        });

        // A buffer op is still running its Observer call. A TTL activation exists to refresh a
        // cold prompt cache before the step's model call, so it must not wait on that op.
        releaseChunkWrite = BufferingCoordinator.trackChunkWrite(`obs:thread:${threadId}`);
        let settled = false;
        const activation = om.activate({ threadId, checkThreshold: true, messages }).finally(() => (settled = true));
        await vi.advanceTimersByTimeAsync(10);
        expect(settled).toBe(true);
        expect((await activation).activated).toBe(true);
      } finally {
        releaseChunkWrite?.();
        vi.useRealTimers();
      }
    });

    it('does not activate buffered observations when observation.activateAfterIdle disables the top-level ttl', async () => {
      vi.useFakeTimers();
      try {
        const now = new Date('2026-04-14T12:00:00.000Z');
        vi.setSystemTime(now);

        const om = new ObservationalMemory({
          storage,
          scope: 'thread',
          activateAfterIdle: 300_000,
          observation: {
            model: createMockObserverModel(),
            messageTokens: 50_000,
            bufferTokens: 5_000,
            activateAfterIdle: false,
          },
          reflection: {
            model: createMockReflectorModel(),
            observationTokens: 50_000,
          },
        });
        const staleAssistantPartTime = now.getTime() - 301_000;
        const messages: MastraDBMessage[] = [
          {
            ...createTestMessage(
              'Earlier question',
              'user',
              'ttl-disabled-user-1',
              new Date(staleAssistantPartTime - 1000),
            ),
            threadId,
          },
          {
            ...createTestMessage(
              'Earlier answer',
              'assistant',
              'ttl-disabled-assistant-1',
              new Date(staleAssistantPartTime),
            ),
            threadId,
            content: {
              format: 2,
              parts: [{ type: 'text', text: 'Earlier answer', createdAt: staleAssistantPartTime }],
            } as MastraMessageContentV2,
          },
          {
            ...createTestMessage('Latest user follow-up', 'user', 'ttl-disabled-user-2', now),
            threadId,
          },
        ];

        await storage.saveMessages({ messages });
        await om.buffer({ threadId, messages });

        const { record } = await om.getStatus({ threadId, messages });
        await storage.updateBufferedObservations({
          id: record!.id,
          chunk: {
            observations: '- Buffered observation',
            tokenCount: 80,
            messageIds: ['ttl-disabled-user-1', 'ttl-disabled-assistant-1'],
            cycleId: 'ttl-disabled-cycle-1',
            messageTokens: 200,
            lastObservedAt: new Date(staleAssistantPartTime),
          },
        });

        const result = await om.activate({ threadId, checkThreshold: true, messages });

        expect(result.activated).toBe(false);
      } finally {
        vi.useRealTimers();
      }
    });

    it('does not activate when ttl has not expired and pending tokens stay below threshold', async () => {
      vi.useFakeTimers();
      try {
        const now = new Date('2026-04-14T12:00:00.000Z');
        vi.setSystemTime(now);

        const om = new ObservationalMemory({
          storage,
          scope: 'thread',
          activateAfterIdle: 300_000,
          observation: {
            model: createMockObserverModel(),
            messageTokens: 50_000,
            bufferTokens: 5_000,
          },
          reflection: {
            model: createMockReflectorModel(),
            observationTokens: 50_000,
          },
        });
        const recentAssistantPartTime = now.getTime() - 60_000;
        const messages: MastraDBMessage[] = [
          {
            ...createTestMessage('Earlier question', 'user', 'ttl-user-3', new Date(recentAssistantPartTime - 1000)),
            threadId,
          },
          {
            ...createTestMessage('Recent answer', 'assistant', 'ttl-assistant-2', new Date(recentAssistantPartTime)),
            threadId,
            content: {
              format: 2,
              parts: [{ type: 'text', text: 'Recent answer', createdAt: recentAssistantPartTime }],
            } as MastraMessageContentV2,
          },
          {
            ...createTestMessage('Latest user follow-up', 'user', 'ttl-user-4', now),
            threadId,
          },
        ];

        await storage.saveMessages({ messages });
        await om.buffer({ threadId, messages });

        const { record } = await om.getStatus({ threadId, messages });
        await storage.updateBufferedObservations({
          id: record!.id,
          chunk: {
            observations: '- Buffered observation',
            tokenCount: 80,
            messageIds: ['ttl-user-3', 'ttl-assistant-2'],
            cycleId: 'ttl-cycle-2',
            messageTokens: 200,
            lastObservedAt: new Date(recentAssistantPartTime),
          },
        });

        const result = await om.activate({ threadId, checkThreshold: true, messages });

        expect(result.activated).toBe(false);
      } finally {
        vi.useRealTimers();
      }
    });

    it('ignores trailing data parts when calculating last activity for ttl activation', async () => {
      vi.useFakeTimers();
      try {
        const now = new Date('2026-04-14T12:00:00.000Z');
        vi.setSystemTime(now);

        const om = new ObservationalMemory({
          storage,
          scope: 'thread',
          activateAfterIdle: 300_000,
          observation: {
            model: createMockObserverModel(),
            messageTokens: 50_000,
            bufferTokens: 5_000,
          },
          reflection: {
            model: createMockReflectorModel(),
            observationTokens: 50_000,
          },
        });
        const staleAssistantPartTime = now.getTime() - 301_000;
        const messages: MastraDBMessage[] = [
          {
            ...createTestMessage(
              'Earlier question',
              'user',
              'ttl-user-data-1',
              new Date(staleAssistantPartTime - 1000),
            ),
            threadId,
          },
          {
            ...createTestMessage(
              'Earlier answer',
              'assistant',
              'ttl-assistant-data-1',
              new Date(staleAssistantPartTime),
            ),
            threadId,
            content: {
              format: 2,
              parts: [
                { type: 'text', text: 'Earlier answer', createdAt: staleAssistantPartTime },
                { type: 'data-tool-result', data: { ok: true }, createdAt: now.getTime() - 1_000 },
              ],
            } as MastraMessageContentV2,
          },
          {
            ...createTestMessage('Latest user follow-up', 'user', 'ttl-user-data-2', now),
            threadId,
          },
        ];

        await storage.saveMessages({ messages });
        await om.buffer({ threadId, messages });

        const { record } = await om.getStatus({ threadId, messages });
        await storage.updateBufferedObservations({
          id: record!.id,
          chunk: {
            observations: '- Buffered observation',
            tokenCount: 80,
            messageIds: ['ttl-user-data-1', 'ttl-assistant-data-1'],
            cycleId: 'ttl-cycle-data-1',
            messageTokens: 200,
            lastObservedAt: new Date(staleAssistantPartTime),
          },
        });

        const result = await om.activate({ threadId, checkThreshold: true, messages });

        expect(result.activated).toBe(true);
      } finally {
        vi.useRealTimers();
      }
    });

    it('falls back to assistant message createdAt for legacy messages when calculating last activity', async () => {
      vi.useFakeTimers();
      try {
        const now = new Date('2026-04-14T12:00:00.000Z');
        vi.setSystemTime(now);

        const om = new ObservationalMemory({
          storage,
          scope: 'thread',
          activateAfterIdle: 300_000,
          observation: {
            model: createMockObserverModel(),
            messageTokens: 50_000,
            bufferTokens: 5_000,
          },
          reflection: {
            model: createMockReflectorModel(),
            observationTokens: 50_000,
          },
        });
        const staleAssistantMessageTime = now.getTime() - 301_000;
        const messages: MastraDBMessage[] = [
          {
            ...createTestMessage(
              'Earlier question',
              'user',
              'ttl-user-legacy-1',
              new Date(staleAssistantMessageTime - 1000),
            ),
            threadId,
          },
          {
            id: 'ttl-assistant-legacy-1',
            threadId,
            resourceId: 'test-resource',
            role: 'assistant',
            type: 'text',
            content: 'Earlier answer',
            createdAt: new Date(staleAssistantMessageTime),
          } as unknown as MastraDBMessage,
          {
            ...createTestMessage('Latest user follow-up', 'user', 'ttl-user-legacy-2', now),
            threadId,
          },
        ];

        await storage.saveMessages({ messages });
        await om.buffer({ threadId, messages });

        const { record } = await om.getStatus({ threadId, messages });
        await storage.updateBufferedObservations({
          id: record!.id,
          chunk: {
            observations: '- Buffered legacy observation',
            tokenCount: 80,
            messageIds: ['ttl-user-legacy-1', 'ttl-assistant-legacy-1'],
            cycleId: 'ttl-cycle-legacy-1',
            messageTokens: 200,
            lastObservedAt: new Date(staleAssistantMessageTime),
          },
        });

        const result = await om.activate({ threadId, checkThreshold: true, messages });

        expect(result.activated).toBe(true);
      } finally {
        vi.useRealTimers();
      }
    });

    it('activates from stored messages when activateAfterIdle has expired and messages are omitted', async () => {
      vi.useFakeTimers();
      try {
        const now = new Date('2026-04-14T12:00:00.000Z');
        vi.setSystemTime(now);

        const om = createOM(storage, { messageTokens: 50_000, bufferTokens: 5_000, activateAfterIdle: '5m' });
        const staleAssistantPartTime = now.getTime() - 301_000;
        const messages: MastraDBMessage[] = [
          {
            ...createTestMessage(
              'Earlier question',
              'user',
              'ttl-user-string-1',
              new Date(staleAssistantPartTime - 1000),
            ),
            threadId,
          },
          {
            ...createTestMessage(
              'Earlier answer',
              'assistant',
              'ttl-assistant-string-1',
              new Date(staleAssistantPartTime),
            ),
            threadId,
            content: {
              format: 2,
              parts: [{ type: 'text', text: 'Earlier answer', createdAt: staleAssistantPartTime }],
            } as MastraMessageContentV2,
          },
          {
            ...createTestMessage('Latest user follow-up', 'user', 'ttl-user-string-2', now),
            threadId,
          },
        ];

        await storage.saveMessages({ messages });
        await om.buffer({ threadId, messages });

        const { record } = await om.getStatus({ threadId, messages });
        await storage.updateBufferedObservations({
          id: record!.id,
          chunk: {
            observations: '- Buffered observation',
            tokenCount: 80,
            messageIds: ['ttl-user-string-1', 'ttl-assistant-string-1'],
            cycleId: 'ttl-cycle-string-1',
            messageTokens: 200,
            lastObservedAt: new Date(staleAssistantPartTime),
          },
        });

        const result = await om.activate({ threadId, checkThreshold: true });

        expect(result.activated).toBe(true);
      } finally {
        vi.useRealTimers();
      }
    });

    it('keeps existing threshold behavior when activateAfterIdle is undefined', async () => {
      vi.useFakeTimers();
      try {
        const now = new Date('2026-04-14T12:00:00.000Z');
        vi.setSystemTime(now);

        const om = createOM(storage, { messageTokens: 50_000, bufferTokens: 5_000 });
        const oldAssistantPartTime = now.getTime() - 600_000;
        const messages: MastraDBMessage[] = [
          {
            ...createTestMessage('Earlier question', 'user', 'ttl-user-5', new Date(oldAssistantPartTime - 1000)),
            threadId,
          },
          {
            ...createTestMessage('Old answer', 'assistant', 'ttl-assistant-3', new Date(oldAssistantPartTime)),
            threadId,
            content: {
              format: 2,
              parts: [{ type: 'text', text: 'Old answer', createdAt: oldAssistantPartTime }],
            } as MastraMessageContentV2,
          },
          {
            ...createTestMessage('Latest user follow-up', 'user', 'ttl-user-6', now),
            threadId,
          },
        ];

        await storage.saveMessages({ messages });
        await om.buffer({ threadId, messages });

        const result = await om.activate({ threadId, checkThreshold: true, messages });

        expect(result.activated).toBe(false);
      } finally {
        vi.useRealTimers();
      }
    });

    it('does not use ttl activation when there is no assistant message', async () => {
      vi.useFakeTimers();
      try {
        const now = new Date('2026-04-14T12:00:00.000Z');
        vi.setSystemTime(now);

        const om = createOM(storage, { messageTokens: 50_000, bufferTokens: 5_000, activateAfterIdle: 300_000 });
        const messages: MastraDBMessage[] = [
          {
            ...createTestMessage('First user message', 'user', 'ttl-user-7', new Date(now.getTime() - 600_000)),
            threadId,
          },
          {
            ...createTestMessage('Second user message', 'user', 'ttl-user-8', now),
            threadId,
          },
        ];

        await storage.saveMessages({ messages });
        await om.buffer({ threadId, messages });

        const result = await om.activate({ threadId, checkThreshold: true, messages });

        expect(result.activated).toBe(false);
      } finally {
        vi.useRealTimers();
      }
    });

    it('emits ttl activation metadata in activation markers when ttl triggers activation', async () => {
      vi.useFakeTimers();
      try {
        const now = new Date('2026-04-14T12:00:00.000Z');
        vi.setSystemTime(now);

        const om = createOM(storage, { messageTokens: 50_000, bufferTokens: 5_000, activateAfterIdle: 300_000 });
        const staleAssistantPartTime = now.getTime() - 301_000;
        const messages: MastraDBMessage[] = [
          {
            ...createTestMessage(
              'Earlier question',
              'user',
              'ttl-user-marker-1',
              new Date(staleAssistantPartTime - 1000),
            ),
            threadId,
          },
          {
            ...createTestMessage(
              'Earlier answer',
              'assistant',
              'ttl-assistant-marker-1',
              new Date(staleAssistantPartTime),
            ),
            threadId,
            content: {
              format: 2,
              parts: [{ type: 'text', text: 'Earlier answer', createdAt: staleAssistantPartTime }],
            } as MastraMessageContentV2,
          },
          {
            ...createTestMessage('Latest user follow-up', 'user', 'ttl-user-marker-2', now),
            threadId,
          },
        ];

        await storage.saveMessages({ messages });
        const { record } = await om.getStatus({ threadId, messages });
        await storage.updateBufferedObservations({
          id: record!.id,
          chunk: {
            observations: '- Buffered observation',
            tokenCount: 80,
            messageIds: ['ttl-user-marker-1', 'ttl-assistant-marker-1'],
            cycleId: 'ttl-marker-cycle-1',
            messageTokens: 200,
            lastObservedAt: new Date(staleAssistantPartTime),
          },
        });

        const capturedParts: any[] = [];
        const mockWriter = {
          custom: async (part: any) => {
            capturedParts.push(part);
          },
        };

        const result = await om.activate({ threadId, checkThreshold: true, messages, writer: mockWriter as any });

        expect(result.activated).toBe(true);
        expect(capturedParts).toContainEqual(
          expect.objectContaining({
            type: 'data-om-activation',
            data: expect.objectContaining({
              cycleId: 'ttl-marker-cycle-1',
              triggeredBy: 'ttl',
              lastActivityAt: staleAssistantPartTime,
              ttlExpiredMs: 301_000,
              config: expect.objectContaining({ activateAfterIdle: 300_000 }),
            }),
          }),
        );
      } finally {
        vi.useRealTimers();
      }
    });

    it('emits the resolved auto ttl in activation marker config', async () => {
      vi.useFakeTimers();
      try {
        const now = new Date('2026-04-14T12:00:00.000Z');
        vi.setSystemTime(now);

        const om = createOM(storage, { messageTokens: 50_000, bufferTokens: 5_000, activateAfterIdle: 'auto' });
        const staleAssistantPartTime = now.getTime() - 3_601_000;
        const messages: MastraDBMessage[] = [
          {
            ...createTestMessage(
              'Earlier question',
              'user',
              'ttl-auto-user-marker-1',
              new Date(staleAssistantPartTime - 1000),
            ),
            threadId,
          },
          {
            ...createTestMessage(
              'Earlier answer',
              'assistant',
              'ttl-auto-assistant-marker-1',
              new Date(staleAssistantPartTime),
            ),
            threadId,
            content: {
              format: 2,
              parts: [{ type: 'text', text: 'Earlier answer', createdAt: staleAssistantPartTime }],
            } as MastraMessageContentV2,
          },
          {
            ...createTestMessage('Latest user follow-up', 'user', 'ttl-auto-user-marker-2', now),
            threadId,
          },
        ];

        await storage.saveMessages({ messages });
        const { record } = await om.getStatus({ threadId, messages });
        await storage.updateBufferedObservations({
          id: record!.id,
          chunk: {
            observations: '- Buffered observation',
            tokenCount: 80,
            messageIds: ['ttl-auto-user-marker-1', 'ttl-auto-assistant-marker-1'],
            cycleId: 'ttl-auto-marker-cycle-1',
            messageTokens: 200,
            lastObservedAt: new Date(staleAssistantPartTime),
          },
        });

        const capturedParts: any[] = [];
        const mockWriter = {
          custom: async (part: any) => {
            capturedParts.push(part);
          },
        };

        const result = await om.activate({
          threadId,
          checkThreshold: true,
          messages,
          writer: mockWriter as any,
          currentModel: { provider: 'openai', modelId: 'gpt-5.5' },
        });

        expect(result.activated).toBe(true);
        expect(capturedParts).toContainEqual(
          expect.objectContaining({
            type: 'data-om-activation',
            data: expect.objectContaining({
              cycleId: 'ttl-auto-marker-cycle-1',
              triggeredBy: 'ttl',
              ttlExpiredMs: 3_601_000,
              config: expect.objectContaining({ activateAfterIdle: 3_600_000 }),
            }),
          }),
        );
      } finally {
        vi.useRealTimers();
      }
    });

    describe('per-provider map', () => {
      const anthropicModel = { provider: 'anthropic.messages', modelId: 'claude-sonnet-4-5' };
      const openaiModel = { provider: 'openai.responses', modelId: 'gpt-5.4' };

      async function activateAfterIdleFor({
        activateAfterIdle,
        observationActivateAfterIdle,
        idleMs,
        currentModel,
      }: {
        activateAfterIdle?: ActivationTTL;
        observationActivateAfterIdle?: ActivationTTL;
        idleMs: number;
        currentModel?: { provider: string; modelId: string };
      }) {
        vi.useFakeTimers();
        try {
          const now = new Date('2026-04-14T12:00:00.000Z');
          vi.setSystemTime(now);

          const om = new ObservationalMemory({
            storage,
            scope: 'thread',
            activateAfterIdle,
            observation: {
              model: createMockObserverModel(),
              messageTokens: 50_000,
              bufferTokens: 5_000,
              activateAfterIdle: observationActivateAfterIdle,
            },
            reflection: {
              model: createMockReflectorModel(),
              observationTokens: 50_000,
            },
          });
          const assistantPartTime = now.getTime() - idleMs;
          const messages: MastraDBMessage[] = [
            {
              ...createTestMessage('Earlier question', 'user', 'map-user-1', new Date(assistantPartTime - 1000)),
              threadId,
            },
            {
              ...createTestMessage('Earlier answer', 'assistant', 'map-assistant-1', new Date(assistantPartTime)),
              threadId,
              content: {
                format: 2,
                parts: [{ type: 'text', text: 'Earlier answer', createdAt: assistantPartTime }],
              } as MastraMessageContentV2,
            },
            { ...createTestMessage('Latest user follow-up', 'user', 'map-user-2', now), threadId },
          ];

          await storage.saveMessages({ messages });
          const { record } = await om.getStatus({ threadId, messages });
          await storage.updateBufferedObservations({
            id: record!.id,
            chunk: {
              observations: '- Buffered observation',
              tokenCount: 80,
              messageIds: ['map-user-1', 'map-assistant-1'],
              cycleId: 'map-cycle-1',
              messageTokens: 200,
              lastObservedAt: new Date(assistantPartTime),
            },
          });

          const capturedParts: any[] = [];
          const writer = { custom: async (part: any) => void capturedParts.push(part) };
          const result = await om.activate({
            threadId,
            checkThreshold: true,
            messages,
            writer: writer as any,
            currentModel,
          });
          return { activated: result.activated, capturedParts };
        } finally {
          vi.useRealTimers();
        }
      }

      const anthropicHour = { default: 'auto', anthropic: '1h' } as const;

      it('waits for the anthropic entry instead of the auto 5m ttl', async () => {
        const result = await activateAfterIdleFor({
          activateAfterIdle: anthropicHour,
          idleMs: 10 * 60_000,
          currentModel: anthropicModel,
        });

        expect(result.activated).toBe(false);
      });

      it('activates once the anthropic entry expires and emits the resolved number in the marker', async () => {
        const result = await activateAfterIdleFor({
          activateAfterIdle: anthropicHour,
          idleMs: 61 * 60_000,
          currentModel: anthropicModel,
        });

        expect(result.activated).toBe(true);
        const activation = result.capturedParts.find(part => part.type === 'data-om-activation');
        expect(activation?.data).toMatchObject({ triggeredBy: 'ttl', ttlExpiredMs: 61 * 60_000 });
        expect(activation?.data.config.activateAfterIdle).toBe(3_600_000);
      });

      it('uses default for providers without an entry', async () => {
        const result = await activateAfterIdleFor({
          activateAfterIdle: anthropicHour,
          idleMs: 10 * 60_000,
          currentModel: openaiModel,
        });

        expect(result.activated).toBe(true);
        const activation = result.capturedParts.find(part => part.type === 'data-om-activation');
        expect(activation?.data).toMatchObject({ triggeredBy: 'ttl', config: { activateAfterIdle: 300_000 } });
      });

      it('matches provider keys case-insensitively', async () => {
        const result = await activateAfterIdleFor({
          activateAfterIdle: { default: 'auto', Anthropic: '1h' },
          idleMs: 10 * 60_000,
          currentModel: anthropicModel,
        });

        expect(result.activated).toBe(false);
      });

      it('lets observation.activateAfterIdle replace the top-level map without merging', async () => {
        const result = await activateAfterIdleFor({
          activateAfterIdle: anthropicHour,
          observationActivateAfterIdle: { default: '2m' },
          idleMs: 10 * 60_000,
          currentModel: anthropicModel,
        });

        expect(result.activated).toBe(true);
      });

      it('lets observation.activateAfterIdle false disable a top-level map', async () => {
        const result = await activateAfterIdleFor({
          activateAfterIdle: anthropicHour,
          observationActivateAfterIdle: false,
          idleMs: 61 * 60_000,
          currentModel: anthropicModel,
        });

        expect(result.activated).toBe(false);
      });

      it('keeps a JSON-sourced "__proto__" key as a provider entry', async () => {
        const result = await activateAfterIdleFor({
          activateAfterIdle: JSON.parse('{"__proto__": "1h", "default": "1m"}'),
          idleMs: 10 * 60_000,
          currentModel: { provider: '__proto__', modelId: 'model' },
        });

        expect(result.activated).toBe(false);
      });

      it('omits the map from buffering markers', async () => {
        const om = new ObservationalMemory({
          storage,
          scope: 'thread',
          activateAfterIdle: anthropicHour,
          observation: { model: createMockObserverModel(), messageTokens: 500, bufferTokens: 0.2 },
          reflection: { model: createMockReflectorModel(), observationTokens: 50_000 },
        });
        await storage.saveMessages({ messages: createBulkMessages(5, threadId) });

        const capturedParts: any[] = [];
        const writer = { custom: async (part: any) => void capturedParts.push(part) };
        await om.buffer({ threadId, writer: writer as any });

        const markersWithConfig = capturedParts.filter(part => part.data?.config);
        expect(markersWithConfig.length).toBeGreaterThan(0);
        for (const marker of markersWithConfig) {
          expect(marker.data.config.activateAfterIdle).toBeUndefined();
        }
      });

      it.each([
        [{ anthropic: 'nope' }, 'activateAfterIdle.anthropic'],
        [{ anthropic: { ttl: '1h' } }, 'activateAfterIdle.anthropic'],
        [{ anthropic: null }, 'activateAfterIdle.anthropic'],
        [{ anthropic: ['1h'] }, 'activateAfterIdle.anthropic'],
        [['1h'], 'object of per-provider TTLs'],
        [null, 'object of per-provider TTLs'],
        [{ '  ': '1h' }, 'empty provider key'],
        [{}, 'at least one provider'],
        [{ anthropic: undefined }, 'at least one provider'],
        [{ Anthropic: '1h', anthropic: '5m' }, 'case-insensitive'],
        [{ 'anthropic.messages': '1h' }, 'instead of "anthropic.messages"'],
        [{ 'openrouter/anthropic': '1h' }, 'not a valid provider key'],
      ])('rejects %j', (activateAfterIdle, message) => {
        expect(() => createOM(storage, { activateAfterIdle: activateAfterIdle as any })).toThrow(message);
      });

      it('names the nested path in observation errors', () => {
        expect(
          () =>
            new ObservationalMemory({
              storage,
              scope: 'thread',
              observation: {
                model: createMockObserverModel(),
                messageTokens: 50_000,
                activateAfterIdle: { anthropic: 'nope' },
              },
              reflection: { model: createMockReflectorModel(), observationTokens: 50_000 },
            }),
        ).toThrow('observation.activateAfterIdle.anthropic');
      });

      it('keeps scalar error messages unchanged', () => {
        expect(() => createOM(storage, { activateAfterIdle: 'nope' })).toThrow(
          'activateAfterIdle must be a non-negative number of milliseconds or a duration string like "5m" or "1hr".',
        );
      });
    });
  });
});

// =============================================================================
// reflect()
// =============================================================================

describe('reflect()', () => {
  let storage: InMemoryMemory;
  let om: ObservationalMemory;
  const threadId = 'reflect-thread';

  beforeEach(() => {
    storage = createInMemoryStorage();
    om = createOM(storage, { observationTokens: 50_000 });
  });

  it('should return reflected=false when no observations exist', async () => {
    const result = await om.reflect(threadId);
    expect(result.reflected).toBe(false);
    expect(result.usage).toBeUndefined();
  });

  it('should reflect when observations exist', async () => {
    // First observe to create observations
    await storage.saveMessages({ messages: createBulkMessages(10, threadId) });
    await om.observe({ threadId });

    const result = await om.reflect(threadId);
    expect(result.reflected).toBe(true);
    expect(result.record.generationCount).toBeGreaterThan(0);
    expect(result.record.activeObservations).toBeTruthy();
    expect(result.usage).toEqual(
      expect.objectContaining({ inputTokens: expect.any(Number), outputTokens: expect.any(Number) }),
    );
  });

  describe('transform hooks', () => {
    it('preserves thread context in thread-scoped buffered reflection transforms', async () => {
      const resourceId = 'buffered-reflection-resource';
      await storage.saveThread({
        thread: {
          id: threadId,
          resourceId,
          title: threadId,
          metadata: {},
          createdAt: new Date(),
          updatedAt: new Date(),
        },
      });
      const beforeReflection = vi.fn();
      const afterReflection = vi.fn(() => ({ observations: '* transformed buffered reflection' }));
      const transformOm = new ObservationalMemory({
        storage,
        scope: 'thread',
        hooks: { beforeReflection, afterReflection },
        observation: { model: createMockObserverModel(), messageTokens: 100 },
        reflection: { model: createMockReflectorModel(), observationTokens: 1000, bufferActivation: 0.01 },
      });
      const messages = createBulkMessages(10, threadId).map(message => ({ ...message, resourceId }));
      await storage.saveMessages({ messages });
      const result = await transformOm.observe({ threadId, resourceId, messages });
      expect(result.observed).toBe(true);
      await transformOm.waitForBuffering(threadId, resourceId, 5000);

      expect(beforeReflection).toHaveBeenCalledWith(
        expect.objectContaining({ threadId, resourceId, trigger: 'manual' }),
      );
      expect(afterReflection).toHaveBeenCalledWith(
        expect.objectContaining({ threadId, resourceId, trigger: 'manual' }),
      );
      const record = await transformOm.getRecord(threadId, resourceId);
      expect(record?.bufferedReflection).toContain('transformed buffered reflection');
    });

    it('rejects resource-scoped async reflection before transform hooks can run', () => {
      const beforeReflection = vi.fn();
      expect(
        () =>
          new ObservationalMemory({
            storage,
            scope: 'resource',
            hooks: { beforeReflection },
            observation: { model: createMockObserverModel(), messageTokens: 100 },
            reflection: { model: createMockReflectorModel(), observationTokens: 1000, bufferActivation: 0.5 },
          }),
      ).toThrow("Async buffering is not yet supported with scope: 'resource'");
      expect(beforeReflection).not.toHaveBeenCalled();
    });

    it('beforeReflection rewrites what the reflector sees and afterReflection rewrites what is persisted', async () => {
      const reflectorModel = createMockReflectorModel();
      const doGenerate = vi.spyOn(reflectorModel, 'doGenerate');
      const doStream = vi.spyOn(reflectorModel, 'doStream');
      const beforeReflection = vi.fn(() => ({ observations: '* REPLACED INPUT FOR REFLECTOR' }));
      const afterReflection = vi.fn(() => ({ observations: '* REPLACED REFLECTION OUTPUT' }));
      const transformOm = createOM(storage, {
        observationTokens: 50_000,
        reflectorModel,
        hooks: { beforeReflection, afterReflection },
      });
      await storage.saveMessages({ messages: createBulkMessages(10, threadId) });
      await transformOm.observe({ threadId });
      const original = await transformOm.getObservations(threadId);

      const result = await transformOm.reflect(threadId);

      expect(result.reflected).toBe(true);
      expect(beforeReflection).toHaveBeenCalledWith(
        expect.objectContaining({ threadId, trigger: 'manual', observations: original }),
      );
      const prompts = JSON.stringify([...doGenerate.mock.calls, ...doStream.mock.calls].map(call => call[0]?.prompt));
      expect(prompts).toContain('REPLACED INPUT FOR REFLECTOR');
      expect(prompts).not.toContain('User discussed various topics');
      expect(afterReflection).toHaveBeenCalledWith(
        expect.objectContaining({ threadId, trigger: 'manual', observations: expect.stringContaining('Condensed') }),
      );
      expect(result.record.activeObservations).toContain('REPLACED REFLECTION OUTPUT');
      expect(result.record.activeObservations).not.toContain('Condensed');
    });

    it('a throwing afterReflection aborts reflect() without creating a generation', async () => {
      const hookError = new Error('reflection transform failed');
      const onReflectionEnd = vi.fn();
      const transformOm = createOM(storage, {
        observationTokens: 50_000,
        hooks: {
          afterReflection: async () => {
            throw hookError;
          },
          onReflectionEnd,
        },
      });
      await storage.saveMessages({ messages: createBulkMessages(10, threadId) });
      await transformOm.observe({ threadId });
      const before = await transformOm.getRecord(threadId);

      // reflect() reports model/transform failures via the result + end hook
      // rather than throwing (only lifecycle hook failures propagate).
      const result = await transformOm.reflect(threadId);

      expect(result.reflected).toBe(false);
      expect(onReflectionEnd).toHaveBeenCalledWith(expect.objectContaining({ error: hookError }));
      const after = await transformOm.getRecord(threadId);
      expect(after!.generationCount).toBe(before!.generationCount);
      expect(after!.activeObservations).toBe(before!.activeObservations);
    });

    it('fires reflection transforms for threshold-triggered reflection during observe()', async () => {
      const beforeReflection = vi.fn();
      const afterReflection = vi.fn(() => ({ observations: '* rewritten sync reflection' }));
      const transformOm = createOM(storage, { observationTokens: 5, hooks: { beforeReflection, afterReflection } });

      const result = await transformOm.observe({ threadId, messages: createBulkMessages(10, threadId) });

      expect(result.reflected).toBe(true);
      expect(beforeReflection).toHaveBeenCalledOnce();
      expect(beforeReflection).toHaveBeenCalledWith(expect.objectContaining({ threadId, trigger: 'manual' }));
      expect(afterReflection).toHaveBeenCalledOnce();
      expect(result.record.activeObservations).toContain('rewritten sync reflection');
    });
  });

  it('should create a new generation on reflect', async () => {
    await storage.saveMessages({ messages: createBulkMessages(10, threadId) });
    await om.observe({ threadId });

    const beforeReflect = await om.getRecord(threadId);
    const genBefore = beforeReflect!.generationCount;

    await om.reflect(threadId);

    const afterReflect = await om.getRecord(threadId);
    expect(afterReflect!.generationCount).toBe(genBefore + 1);
  });

  it('should accept a custom prompt for reflection guidance', async () => {
    await storage.saveMessages({ messages: createBulkMessages(10, threadId) });
    await om.observe({ threadId });

    // This shouldn't throw — the prompt is passed to the reflector
    const result = await om.reflect(threadId, undefined, 'Focus on action items');
    expect(result.reflected).toBe(true);
  });

  it('persists extracted values produced by manual reflection', async () => {
    await storage.saveThread({
      thread: {
        id: threadId,
        resourceId: 'reflect-resource',
        title: 'Reflect thread',
        metadata: {},
        createdAt: new Date(),
        updatedAt: new Date(),
      },
    });
    const priority = new Extractor({
      name: 'Priority',
      instructions: 'Extract the current priority.',
    });
    const reflectOm = createOM(storage, {
      reflectionExtract: [priority],
      reflectorModel: createMockReflectorModel(
        `<observations>
* Condensed: User discussed priority.
</observations>
<extracted-values>
{"priority":"high"}
</extracted-values>`,
      ),
    });

    await storage.saveMessages({ messages: createBulkMessages(10, threadId) });
    await reflectOm.observe({ threadId });

    const result = await reflectOm.reflect(threadId);

    expect(result.reflected).toBe(true);
    const thread = await storage.getThreadById({ threadId });
    expect(getThreadOMMetadata(thread?.metadata)?.extracted).toMatchObject({ priority: 'high' });
  });

  it('keeps thread metadata another writer saves while the Reflector is running', async () => {
    await storage.saveThread({
      thread: {
        id: threadId,
        resourceId: 'reflect-resource',
        title: 'Reflect thread',
        metadata: { custom: 'saved before the reflection' },
        createdAt: new Date(),
        updatedAt: new Date(),
      },
    });
    const reflectorModel = createMockReflectorModel(
      `<observations>
* Condensed: User discussed priority.
</observations>
<extracted-values>
{"priority":"high"}
</extracted-values>`,
    );
    let reflectorStarted!: () => void;
    const reflectorCalled = new Promise<void>(resolve => (reflectorStarted = resolve));
    let releaseReflector!: () => void;
    const reflectorReleased = new Promise<void>(resolve => (releaseReflector = resolve));
    const generate = reflectorModel.doGenerate.bind(reflectorModel);
    vi.spyOn(reflectorModel, 'doGenerate').mockImplementation(async options => {
      reflectorStarted();
      await reflectorReleased;
      return generate(options);
    });
    const stream = reflectorModel.doStream.bind(reflectorModel);
    vi.spyOn(reflectorModel, 'doStream').mockImplementation(async options => {
      reflectorStarted();
      await reflectorReleased;
      return stream(options);
    });
    const reflectOm = createOM(storage, {
      reflectionExtract: [new Extractor({ name: 'Priority', instructions: 'Extract the current priority.' })],
      reflectorModel,
    });
    await storage.saveMessages({ messages: createBulkMessages(10, threadId) });
    await reflectOm.observe({ threadId });
    expect(getThreadOMMetadata((await storage.getThreadById({ threadId }))?.metadata)?.currentTask).toBeTruthy();

    const reflecting = reflectOm.reflect(threadId);
    await reflectorCalled;
    await storage.updateThreadMetadata({
      id: threadId,
      update: thread => {
        const mastra = thread.metadata?.mastra;
        return {
          ...thread.metadata,
          custom: 'saved by the app',
          mastra: { ...(typeof mastra === 'object' ? mastra : {}), other: 'saved by another feature' },
        };
      },
    });
    // An observation that lands meanwhile moves the task on; the Reflector extracted no task of its own.
    await storage.updateThreadMetadata({
      id: threadId,
      update: thread => setThreadOMMetadata(thread.metadata, { currentTask: 'Task from a later observation' }),
    });
    releaseReflector();
    const result = await reflecting;

    expect(result.reflected).toBe(true);
    const metadata = (await storage.getThreadById({ threadId }))?.metadata;
    expect(metadata?.custom).toBe('saved by the app');
    expect(metadata?.mastra).toMatchObject({ other: 'saved by another feature' });
    expect(getThreadOMMetadata(metadata)).toMatchObject({
      currentTask: 'Task from a later observation',
      extracted: { priority: 'high' },
    });
  });

  it('should preserve history across multiple reflections', async () => {
    await storage.saveMessages({ messages: createBulkMessages(10, threadId) });
    await om.observe({ threadId });
    await om.reflect(threadId);

    // Add more messages and observe again
    const newMsgs = createBulkMessages(10, threadId, Date.now() + 100_000).map((m, i) => ({
      ...m,
      id: `${threadId}-r2-${i}`,
    }));
    await storage.saveMessages({ messages: newMsgs });
    await om.observe({ threadId });
    await om.reflect(threadId);

    const history = await om.getHistory(threadId);
    expect(history.length).toBeGreaterThanOrEqual(2);
  });

  it('should handle reflector failure gracefully', async () => {
    const failingReflector = new MockLanguageModelV2({
      doGenerate: async () => {
        throw new Error('Reflector failed');
      },
      doStream: async () => {
        throw new Error('Reflector failed');
      },
    });

    const failOm = createOM(storage, { reflectorModel: failingReflector });
    await storage.saveMessages({ messages: createBulkMessages(10, threadId) });
    await failOm.observe({ threadId });

    // reflect() catches errors and returns reflected=false
    const result = await failOm.reflect(threadId);
    expect(result.reflected).toBe(false);
    expect(result.record).toBeTruthy();
  });
});

// =============================================================================
// buildContextSystemMessage()
// =============================================================================

describe('buildContextSystemMessage()', () => {
  let storage: InMemoryMemory;
  let om: ObservationalMemory;
  const threadId = 'ctx-thread';

  beforeEach(() => {
    storage = createInMemoryStorage();
    om = createOM(storage);
  });

  it('should return undefined when no observations exist', async () => {
    const result = await om.buildContextSystemMessage({ threadId });
    expect(result).toBeUndefined();
  });

  it('should return system message after observation', async () => {
    await storage.saveMessages({ messages: createBulkMessages(10, threadId) });
    await om.observe({ threadId });

    const record = (await om.getRecord(threadId))!;
    const result = await om.buildContextSystemMessage({ threadId, record });

    expect(result).toBeTruthy();
    expect(result).toContain('observations');
  });

  it('should load record from storage when not provided', async () => {
    await storage.saveMessages({ messages: createBulkMessages(10, threadId) });
    await om.observe({ threadId });

    // Call without passing record — should load it internally
    const result = await om.buildContextSystemMessage({ threadId });
    expect(result).toBeTruthy();
  });

  it('should include unobservedContextBlocks when provided', async () => {
    await storage.saveMessages({ messages: createBulkMessages(10, threadId) });
    await om.observe({ threadId });

    const record = (await om.getRecord(threadId))!;
    const result = await om.buildContextSystemMessage({
      threadId,
      record,
      unobservedContextBlocks: 'Additional context from other threads',
    });

    expect(result).toBeTruthy();
  });

  it('should accept a custom currentDate', async () => {
    await storage.saveMessages({ messages: createBulkMessages(10, threadId) });
    await om.observe({ threadId });

    const record = (await om.getRecord(threadId))!;
    // Should not throw with a custom date
    const result = await om.buildContextSystemMessage({
      threadId,
      record,
      currentDate: new Date('2025-01-01'),
    });

    expect(result).toBeTruthy();
  });

  describe('continuation hints injection', () => {
    // Observe to create the record, then overwrite thread metadata to simulate hints
    // persisted by an earlier configuration — the injection decision must depend only
    // on the current config, not on what some previous config stored.
    const seedPersistedHints = async () => {
      await storage.saveMessages({ messages: createBulkMessages(10, threadId) });
      await om.observe({ threadId });
      await storage.saveThread({
        thread: {
          id: threadId,
          resourceId: 'ctx-resource',
          title: 'Context thread',
          metadata: setThreadOMMetadata(
            {},
            { currentTask: 'Ship the report', suggestedResponse: 'Ask about the deadline' },
          ),
          createdAt: new Date(),
          updatedAt: new Date(),
        },
      });
    };

    it('injects persisted hints by default', async () => {
      await seedPersistedHints();

      const result = await om.buildContextSystemMessage({ threadId });

      expect(result).toContain('<current-task>\nShip the report\n</current-task>');
      expect(result).toContain('<suggested-response>\nAsk about the deadline\n</suggested-response>');
    });

    it('does not inject persisted hints once both pipelines disable them', async () => {
      om = createOM(storage, { observationContinuationHints: false, reflectionContinuationHints: false });
      await seedPersistedHints();

      const result = await om.buildContextSystemMessage({ threadId });

      expect(result).toBeTruthy();
      expect(result).not.toContain('<current-task>');
      expect(result).not.toContain('<suggested-response>');
    });

    it('keeps injecting a hint while the other pipeline still produces it', async () => {
      om = createOM(storage, { observationContinuationHints: { suggestedResponse: false } });
      await seedPersistedHints();

      const result = await om.buildContextSystemMessage({ threadId });

      // Reflection still registers the suggested-response extractor, so the persisted
      // value keeps flowing until reflection disables it too.
      expect(result).toContain('<suggested-response>\nAsk about the deadline\n</suggested-response>');
      expect(result).toContain('<current-task>\nShip the report\n</current-task>');
    });
  });

  describe('observations block boundaries', () => {
    const resourceId = 'ctx-resource';
    const twoChunks =
      '- 🔴 Fact one' + ObservationalMemory.createMessageBoundary(new Date('2025-01-01T10:00:00Z')) + '- 🔴 Fact two';

    const seed = async (target: ObservationalMemory, observations: string) => {
      await storage.saveThread({
        thread: {
          id: threadId,
          resourceId,
          title: 'Context thread',
          metadata: setThreadOMMetadata({}, { currentTask: 'Ship the report', suggestedResponse: 'Ask about it' }),
          createdAt: new Date(),
          updatedAt: new Date(),
        },
      });
      const record = await target.getOrCreateRecord(threadId, resourceId);
      await storage.updateActiveObservations({
        id: record.id,
        observations,
        tokenCount: 10,
        lastObservedAt: new Date('2025-01-02T00:00:00Z'),
      });
    };

    // Each chunk is its own closed block, so the log ends on its newest chunk: a prompt-cache breakpoint on that
    // message survives the next append, which only adds messages after it.
    const expectChunkBlocks = (messages: string[], facts: string[]) => {
      const blocks = messages.filter(m => m.startsWith('<observations>'));
      expect(blocks).toHaveLength(facts.length);
      blocks.forEach((block, i) => {
        expect(block).toMatch(/^<observations>\n[\s\S]*\n<\/observations>$/);
        expect(block).toContain(facts[i]!);
      });
      expect(messages).not.toContain('<observations>');
      expect(messages).not.toContain('</observations>');

      const lastBlock = messages.lastIndexOf(blocks.at(-1)!);
      const task = messages.findIndex(m => m.startsWith('<current-task>'));
      const suggested = messages.findIndex(m => m.startsWith('<suggested-response>'));
      expect(task).toBe(lastBlock + 1);
      expect(suggested).toBeGreaterThan(lastBlock);
    };

    it('wraps a single chunk before the continuation hints (thread scope)', async () => {
      await seed(om, '- 🔴 Fact one');

      const messages = await om.buildContextSystemMessages({ threadId, resourceId });

      expectChunkBlocks(messages!, ['Fact one']);
    });

    it('wraps each chunk in its own block (thread scope)', async () => {
      await seed(om, twoChunks);

      const messages = await om.buildContextSystemMessages({ threadId, resourceId });

      expectChunkBlocks(messages!, ['Fact one', 'Fact two']);
    });

    it('wraps each chunk in its own block (resource scope)', async () => {
      om = createOM(storage, { scope: 'resource' });
      await seed(om, twoChunks);

      const messages = await om.buildContextSystemMessages({ threadId, resourceId });

      expectChunkBlocks(messages!, ['Fact one', 'Fact two']);
    });

    it('keeps every earlier message unchanged when a chunk is appended', async () => {
      await seed(om, twoChunks);
      const before = (await om.buildContextSystemMessages({ threadId, resourceId }))!;

      const record = await om.getOrCreateRecord(threadId, resourceId);
      await storage.updateActiveObservations({
        id: record.id,
        observations:
          twoChunks + ObservationalMemory.createMessageBoundary(new Date('2025-01-01T11:00:00Z')) + '- 🔴 Fact three',
        tokenCount: 15,
        lastObservedAt: new Date('2025-01-02T00:00:00Z'),
      });
      const after = (await om.buildContextSystemMessages({ threadId, resourceId }))!;

      // Everything up to the end of the log (the message before the continuation hints) must still be in place.
      const logEnd = before.findIndex(m => m.startsWith('<current-task>')) - 1;
      expect(after.slice(0, logEnd + 1)).toEqual(before.slice(0, logEnd + 1));
      expect(after[logEnd + 1]).toContain('Fact three');
    });

    it('closes every block in the joined single-string form', async () => {
      await seed(om, twoChunks);

      const result = (await om.buildContextSystemMessage({ threadId, resourceId }))!;

      expect(result.split('<observations>')).toHaveLength(3);
      expect(result.split('</observations>')).toHaveLength(3);
      const lastClose = result.lastIndexOf('</observations>');
      expect(lastClose).toBeGreaterThan(result.indexOf('Fact two'));
      expect(lastClose).toBeLessThan(result.indexOf('<current-task>'));
      expect(lastClose).toBeLessThan(result.indexOf('<suggested-response>'));
    });
  });
});

// =============================================================================
// getRecord() / getOrCreateRecord() / getObservations()
// =============================================================================

describe('record management', () => {
  let storage: InMemoryMemory;
  let om: ObservationalMemory;
  const threadId = 'record-thread';

  beforeEach(() => {
    storage = createInMemoryStorage();
    om = createOM(storage);
  });

  it('getRecord should return null for non-existent thread', async () => {
    const record = await om.getRecord('nonexistent');
    expect(record).toBeNull();
  });

  it('getOrCreateRecord should create a record if none exists', async () => {
    const record = await om.getOrCreateRecord(threadId);
    expect(record).toBeTruthy();
    expect(record.activeObservations).toBeFalsy();
  });

  it('getOrCreateRecord should return existing record', async () => {
    const first = await om.getOrCreateRecord(threadId);
    const second = await om.getOrCreateRecord(threadId);
    expect(first.id).toBe(second.id);
  });

  it('getOrCreateRecord should deduplicate concurrent initialization', async () => {
    const [first, second] = await Promise.all([om.getOrCreateRecord(threadId), om.getOrCreateRecord(threadId)]);

    expect(first.id).toBe(second.id);
    await expect(storage.getObservationalMemoryHistory(threadId, threadId)).resolves.toHaveLength(1);
  });

  it('getOrCreateRecord should include the storage read in concurrent initialization', async () => {
    const getRecord = storage.getObservationalMemory.bind(storage);
    let readCount = 0;
    let releaseSecondRead!: () => void;
    const secondReadBarrier = new Promise<void>(resolve => {
      releaseSecondRead = resolve;
    });
    const getRecordSpy = vi
      .spyOn(storage, 'getObservationalMemory')
      .mockImplementation((requestedThreadId, requestedResourceId) => {
        // Capture the value at read start. Before the fix, both callers started
        // a read before either registered its initialization. Holding the second
        // null until the first insert completed reproduced the stale-read race.
        const snapshot = getRecord(requestedThreadId, requestedResourceId);
        readCount += 1;
        return readCount === 2 ? secondReadBarrier.then(() => snapshot) : snapshot;
      });
    const initializeSpy = vi.spyOn(storage, 'initializeObservationalMemory');

    const firstPromise = om.getOrCreateRecord(threadId);
    const secondPromise = om.getOrCreateRecord(threadId);
    const first = await firstPromise;
    releaseSecondRead();
    const second = await secondPromise;

    expect(first.id).toBe(second.id);
    expect(getRecordSpy).toHaveBeenCalledTimes(1);
    expect(initializeSpy).toHaveBeenCalledTimes(1);
    await expect(storage.getObservationalMemoryHistory(threadId, threadId)).resolves.toHaveLength(1);
  });

  it('getOrCreateRecord should use one thread identity when a caller omits resourceId', async () => {
    const resourceId = 'record-resource';
    const initializeSpy = vi.spyOn(storage, 'initializeObservationalMemory');
    const [withResource, withoutResource] = await Promise.all([
      om.getOrCreateRecord(threadId, resourceId),
      om.getOrCreateRecord(threadId),
    ]);

    expect(withResource.id).toBe(withoutResource.id);
    expect(withResource.resourceId).toBe(resourceId);
    expect(initializeSpy).toHaveBeenCalledTimes(1);
    await expect(storage.getObservationalMemoryHistory(threadId, resourceId)).resolves.toHaveLength(1);
  });

  it('getOrCreateRecord should deduplicate resource initialization across threads', async () => {
    const resourceId = 'shared-resource';
    const resourceOm = createOM(storage, { scope: 'resource' });
    const [first, second] = await Promise.all([
      resourceOm.getOrCreateRecord('thread-a', resourceId),
      resourceOm.getOrCreateRecord('thread-b', resourceId),
    ]);

    expect(first.id).toBe(second.id);
    await expect(storage.getObservationalMemoryHistory(null, resourceId)).resolves.toHaveLength(1);
  });

  it('getOrCreateRecord should clear failed concurrent initialization before retrying', async () => {
    const initializeRecord = storage.initializeObservationalMemory.bind(storage);
    const initializeSpy = vi
      .spyOn(storage, 'initializeObservationalMemory')
      .mockRejectedValueOnce(new Error('transient initialization failure'))
      .mockImplementation(initializeRecord);

    const attempts = await Promise.allSettled([om.getOrCreateRecord(threadId), om.getOrCreateRecord(threadId)]);

    expect(attempts).toEqual([
      expect.objectContaining({ status: 'rejected', reason: expect.any(Error) }),
      expect.objectContaining({ status: 'rejected', reason: expect.any(Error) }),
    ]);
    expect(initializeSpy).toHaveBeenCalledTimes(1);

    await expect(om.getOrCreateRecord(threadId)).resolves.toBeDefined();
    expect(initializeSpy).toHaveBeenCalledTimes(2);
    await expect(storage.getObservationalMemoryHistory(threadId, threadId)).resolves.toHaveLength(1);
  });

  it('getObservations should return undefined for fresh thread', async () => {
    const obs = await om.getObservations(threadId);
    expect(obs).toBeUndefined();
  });

  it('getObservations should return observations after observe', async () => {
    await storage.saveMessages({ messages: createBulkMessages(10, threadId) });
    await om.observe({ threadId });

    const obs = await om.getObservations(threadId);
    expect(obs).toBeTruthy();
    expect(obs).toContain('User discussed');
  });
});

// =============================================================================
// clear()
// =============================================================================

describe('clear()', () => {
  let storage: InMemoryMemory;
  let om: ObservationalMemory;
  const threadId = 'clear-thread';

  beforeEach(() => {
    storage = createInMemoryStorage();
    om = createOM(storage);
  });

  it('should remove all OM data for thread', async () => {
    await storage.saveMessages({ messages: createBulkMessages(10, threadId) });
    await om.observe({ threadId });

    expect(await om.getObservations(threadId)).toBeTruthy();

    await om.clear(threadId);

    expect(await om.getRecord(threadId)).toBeNull();
    expect(await om.getObservations(threadId)).toBeUndefined();
  });

  it('should allow re-observation after clear', async () => {
    await storage.saveMessages({ messages: createBulkMessages(10, threadId) });
    await om.observe({ threadId });
    await om.clear(threadId);

    // Re-observe with the same messages still in storage
    const result = await om.observe({ threadId });
    expect(result.observed).toBe(true);
    expect(result.record.activeObservations).toBeTruthy();
  });

  it('should not affect other threads', async () => {
    const otherThread = 'other-thread';
    await storage.saveMessages({ messages: createBulkMessages(10, threadId) });
    await storage.saveMessages({ messages: createBulkMessages(10, otherThread) });
    await om.observe({ threadId });
    await om.observe({ threadId: otherThread });

    await om.clear(threadId);

    expect(await om.getRecord(threadId)).toBeNull();
    expect(await om.getRecord(otherThread)).not.toBeNull();
  });
});

// =============================================================================
// getHistory()
// =============================================================================

describe('getHistory()', () => {
  let storage: InMemoryMemory;
  let om: ObservationalMemory;
  const threadId = 'history-thread';

  beforeEach(() => {
    storage = createInMemoryStorage();
    om = createOM(storage, { observationTokens: 50_000 });
  });

  it('should return empty array when no history exists', async () => {
    const history = await om.getHistory(threadId);
    expect(history).toEqual([]);
  });

  it('should return one record after first observation', async () => {
    await storage.saveMessages({ messages: createBulkMessages(10, threadId) });
    await om.observe({ threadId });

    const history = await om.getHistory(threadId);
    expect(history.length).toBe(1);
  });

  it('should return multiple records after reflection', async () => {
    await storage.saveMessages({ messages: createBulkMessages(10, threadId) });
    await om.observe({ threadId });
    await om.reflect(threadId);

    const history = await om.getHistory(threadId);
    expect(history.length).toBe(2);
  });

  it('should respect limit parameter', async () => {
    await storage.saveMessages({ messages: createBulkMessages(10, threadId) });
    await om.observe({ threadId });
    await om.reflect(threadId);

    // Add more and reflect again
    const moreMsgs = createBulkMessages(10, threadId, Date.now() + 100_000).map((m, i) => ({
      ...m,
      id: `${threadId}-h-${i}`,
    }));
    await storage.saveMessages({ messages: moreMsgs });
    await om.observe({ threadId });
    await om.reflect(threadId);

    const all = await om.getHistory(threadId);
    const limited = await om.getHistory(threadId, undefined, 1);

    expect(all.length).toBeGreaterThanOrEqual(2);
    expect(limited.length).toBe(1);
  });
});

// =============================================================================
// getResolvedConfig()
// =============================================================================

describe('getResolvedConfig()', () => {
  it('should return config with scope', async () => {
    const storage = createInMemoryStorage();
    const om = createOM(storage);

    const config = await om.getResolvedConfig();
    expect(config.scope).toBe('thread');
    expect(config.observation).toBeTruthy();
    expect(config.reflection).toBeTruthy();
    expect(config.observation.maxRetries).toBe(8);
    expect(config.observation.failurePolicy).toBe('abort');
    expect(config.reflection.maxRetries).toBe(8);
    expect(config.reflection.failurePolicy).toBe('abort');
  });

  it('should resolve independent observation and reflection failure controls', async () => {
    const storage = createInMemoryStorage();
    const om = createOM(storage, {
      observationMaxRetries: 0,
      observationFailurePolicy: 'continue',
      reflectionMaxRetries: 1,
      reflectionFailurePolicy: 'continue',
    });

    const config = await om.getResolvedConfig();
    expect(config.observation.maxRetries).toBe(0);
    expect(config.observation.failurePolicy).toBe('continue');
    expect(config.reflection.maxRetries).toBe(1);
    expect(config.reflection.failurePolicy).toBe('continue');
  });

  it('should reflect resource scope when configured', async () => {
    const storage = createInMemoryStorage();
    const om = createOM(storage, { scope: 'resource' });

    const config = await om.getResolvedConfig();
    expect(config.scope).toBe('resource');
  });

  it('should surface tiered observer model config without failing resolution', async () => {
    const storage = createInMemoryStorage();
    const om = createOM(storage, {
      observerModel: new ModelByInputTokens({
        upTo: {
          1000: 'openai/gpt-4o-mini',
          5000: 'openai/gpt-4o',
        },
      }),
    });

    const config = await om.getResolvedConfig();

    expect(config.observation.model).toBe('openai/gpt-4o-mini');
    expect(config.observation.routing).toEqual([
      { upTo: 1000, model: 'openai/gpt-4o-mini' },
      { upTo: 5000, model: 'openai/gpt-4o' },
    ]);
  });
});

// =============================================================================
// getStorage() / getTokenCounter() / getObservationConfig() / getReflectionConfig()
// =============================================================================

describe('accessor methods', () => {
  let storage: InMemoryMemory;
  let om: ObservationalMemory;

  beforeEach(() => {
    storage = createInMemoryStorage();
    om = createOM(storage);
  });

  it('getStorage should return the storage instance', () => {
    expect(om.getStorage()).toBe(storage);
  });

  it('getTokenCounter should return a TokenCounter', () => {
    const counter = om.getTokenCounter();
    expect(counter).toBeTruthy();
    expect(typeof counter.countString).toBe('function');
  });

  it('getObservationConfig should return observation config', () => {
    const config = om.getObservationConfig();
    expect(config).toBeTruthy();
    expect(config.messageTokens).toBeDefined();
  });

  it('getReflectionConfig should return reflection config', () => {
    const config = om.getReflectionConfig();
    expect(config).toBeTruthy();
    expect(config.observationTokens).toBeDefined();
  });

  it('config getter should return scope and token thresholds', () => {
    const config = om.config;
    expect(config.scope).toBe('thread');
    expect(config.observation.messageTokens).toBeDefined();
    expect(config.reflection.observationTokens).toBeDefined();
  });
});

// =============================================================================
// waitForBuffering() / awaitBuffering()
// =============================================================================

describe('waitForBuffering()', () => {
  let storage: InMemoryMemory;
  const threadId = 'wait-thread';

  beforeEach(() => {
    storage = createInMemoryStorage();
  });

  it('should resolve immediately when no buffering is in progress', async () => {
    const om = createOM(storage, { messageTokens: 500, bufferTokens: 0.2 });
    // No buffering started — should resolve without hanging
    await om.waitForBuffering(threadId, undefined, 1000);
  });

  it('should resolve after buffer completes', async () => {
    const om = createOM(storage, { messageTokens: 500, bufferTokens: 0.2 });
    await storage.saveMessages({ messages: createBulkMessages(5, threadId) });

    // Start buffering (fire-and-forget)
    const bufferPromise = om.buffer({ threadId });

    // Wait should resolve once buffering completes
    await bufferPromise;
    await om.waitForBuffering(threadId, undefined, 5000);
  });
});

// =============================================================================
// Full lifecycle: getStatus → observe → buildContext → reflect → getHistory
// =============================================================================

describe('full observation lifecycle', () => {
  let storage: InMemoryMemory;
  const threadId = 'lifecycle-thread';

  beforeEach(() => {
    storage = createInMemoryStorage();
  });

  it('should complete the full observe → context → reflect → history cycle', async () => {
    const om = createOM(storage, { observationTokens: 5 }); // Very low to trigger reflection
    await storage.saveMessages({ messages: createBulkMessages(10, threadId) });

    // 1. Check status
    const status = await om.getStatus({ threadId });
    expect(status.shouldObserve).toBe(true);

    // 2. Observe (may auto-reflect due to low threshold)
    const obsResult = await om.observe({ threadId });
    expect(obsResult.observed).toBe(true);

    // 3. Build context — observations exist
    const record = (await om.getRecord(threadId))!;
    const systemMessage = await om.buildContextSystemMessage({ threadId, record });
    expect(systemMessage).toBeTruthy();

    // 4. If not already reflected, manually reflect
    if (!obsResult.reflected) {
      const refResult = await om.reflect(threadId);
      expect(refResult.reflected).toBe(true);
    }

    // 5. History should have entries
    const history = await om.getHistory(threadId);
    expect(history.length).toBeGreaterThanOrEqual(1);

    // 6. Status after observation — no pending messages
    const afterStatus = await om.getStatus({ threadId });
    expect(afterStatus.shouldObserve).toBe(false);
  });

  it('should complete full buffer → activate → observe cycle', async () => {
    const om = createOM(storage, { messageTokens: 500, bufferTokens: 0.2 });
    await storage.saveMessages({ messages: createBulkMessages(5, threadId) });

    // 1. Buffer
    const bufResult = await om.buffer({ threadId });

    if (bufResult.buffered) {
      // 2. Check status — should be able to activate
      const status = await om.getStatus({ threadId });
      expect(status.canActivate).toBe(true);

      // 3. Activate
      const actResult = await om.activate({ threadId });
      expect(actResult.activated).toBe(true);
      expect(actResult.record.activeObservations).toBeTruthy();

      // 4. Build context with activated observations
      const sysMsg = await om.buildContextSystemMessage({ threadId, record: actResult.record });
      expect(sysMsg).toBeTruthy();
    }
  });
});

// =============================================================================
// Multi-thread isolation
// =============================================================================

describe('multi-thread isolation', () => {
  let storage: InMemoryMemory;
  let om: ObservationalMemory;

  beforeEach(() => {
    storage = createInMemoryStorage();
    om = createOM(storage);
  });

  it('observations on one thread should not affect another', async () => {
    await storage.saveMessages({ messages: createBulkMessages(10, 't-1') });
    await storage.saveMessages({ messages: createBulkMessages(10, 't-2') });

    await om.observe({ threadId: 't-1' });

    const obs1 = await om.getObservations('t-1');
    const obs2 = await om.getObservations('t-2');

    expect(obs1).toBeTruthy();
    expect(obs2).toBeUndefined();
  });

  it('status for one thread should be independent of another', async () => {
    await storage.saveMessages({ messages: createBulkMessages(10, 't-1') });

    const status1 = await om.getStatus({ threadId: 't-1' });
    const status2 = await om.getStatus({ threadId: 't-2' });

    expect(status1.shouldObserve).toBe(true);
    expect(status2.shouldObserve).toBe(false);
  });

  it('clearing one thread should not affect another', async () => {
    await storage.saveMessages({ messages: createBulkMessages(10, 't-1') });
    await storage.saveMessages({ messages: createBulkMessages(10, 't-2') });

    await om.observe({ threadId: 't-1' });
    await om.observe({ threadId: 't-2' });

    await om.clear('t-1');

    expect(await om.getObservations('t-1')).toBeUndefined();
    expect(await om.getObservations('t-2')).toBeTruthy();
  });
});

// =============================================================================
// Concurrent operations
// =============================================================================

describe('concurrent operations', () => {
  let storage: InMemoryMemory;
  let om: ObservationalMemory;
  const threadId = 'concurrent-thread';

  beforeEach(() => {
    storage = createInMemoryStorage();
    om = createOM(storage);
  });

  it('concurrent observe calls on same thread should not corrupt state', async () => {
    await storage.saveMessages({ messages: createBulkMessages(10, threadId) });

    // Fire two observe calls concurrently
    const [r1, r2] = await Promise.all([om.observe({ threadId }), om.observe({ threadId })]);

    // At least one should succeed (locking serializes them)
    expect(r1.observed || r2.observed).toBe(true);

    // Record should be consistent
    const record = await om.getRecord(threadId);
    expect(record!.activeObservations).toBeTruthy();
  });

  it('concurrent observe on different threads should both succeed', async () => {
    await storage.saveMessages({ messages: createBulkMessages(10, 'ct-1') });
    await storage.saveMessages({ messages: createBulkMessages(10, 'ct-2') });

    const [r1, r2] = await Promise.all([om.observe({ threadId: 'ct-1' }), om.observe({ threadId: 'ct-2' })]);

    expect(r1.observed).toBe(true);
    expect(r2.observed).toBe(true);
  });
});

// =============================================================================
// Edge cases
// =============================================================================

describe('edge cases', () => {
  let storage: InMemoryMemory;
  const threadId = 'edge-thread';

  beforeEach(() => {
    storage = createInMemoryStorage();
  });

  it('observe with empty messages array should not observe', async () => {
    const om = createOM(storage);
    const result = await om.observe({ threadId, messages: [] });
    expect(result.observed).toBe(false);
  });

  it('buffer with empty messages array should not buffer', async () => {
    const om = createOM(storage, { messageTokens: 500, bufferTokens: 0.2 });
    const result = await om.buffer({ threadId, messages: [] });
    expect(result.buffered).toBe(false);
  });

  it('getStatus after clear returns clean state', async () => {
    const om = createOM(storage);
    await storage.saveMessages({ messages: createBulkMessages(10, threadId) });
    await om.observe({ threadId });
    await om.clear(threadId);

    const status = await om.getStatus({ threadId });
    // Fresh state, but messages still exist in storage
    expect(status.shouldObserve).toBe(true); // Messages still there, record reset
  });

  it('observe → clear → observe should work cleanly', async () => {
    const om = createOM(storage);
    await storage.saveMessages({ messages: createBulkMessages(10, threadId) });

    const r1 = await om.observe({ threadId });
    expect(r1.observed).toBe(true);

    await om.clear(threadId);
    expect(await om.getRecord(threadId)).toBeNull();

    const r2 = await om.observe({ threadId });
    expect(r2.observed).toBe(true);
    expect(r2.record.activeObservations).toBeTruthy();
  });

  it('buildContextSystemMessage with explicit record that has no observations returns undefined', async () => {
    const om = createOM(storage);
    const record = await om.getOrCreateRecord(threadId);
    const result = await om.buildContextSystemMessage({ threadId, record });
    expect(result).toBeUndefined();
  });

  it('reflect after clear returns reflected=false', async () => {
    const om = createOM(storage);
    await storage.saveMessages({ messages: createBulkMessages(10, threadId) });
    await om.observe({ threadId });
    await om.clear(threadId);

    const result = await om.reflect(threadId);
    expect(result.reflected).toBe(false);
  });

  it('getOrCreateRecord should throw for null threadId in thread scope', async () => {
    const om = createOM(storage, { scope: 'thread' });
    await expect(om.getOrCreateRecord(null as any)).rejects.toThrow();
  });

  it('multiple rapid getStatus calls return consistent results', async () => {
    const om = createOM(storage);
    await storage.saveMessages({ messages: createBulkMessages(10, threadId) });

    const results = await Promise.all([
      om.getStatus({ threadId }),
      om.getStatus({ threadId }),
      om.getStatus({ threadId }),
    ]);

    // All should report the same shouldObserve state
    const allShouldObserve = results.every(r => r.shouldObserve === results[0]!.shouldObserve);
    expect(allShouldObserve).toBe(true);
  });
});

// =============================================================================
// getOtherThreadsContext() (resource scope)
// =============================================================================

describe('getOtherThreadsContext()', () => {
  let storage: InMemoryMemory;
  const resourceId = 'resource-1';
  const threadA = 'thread-a';
  const threadB = 'thread-b';

  beforeEach(async () => {
    storage = createInMemoryStorage();

    await storage.saveThread({
      thread: {
        id: threadA,
        resourceId,
        title: 'Thread A',
        metadata: {},
        createdAt: new Date(),
        updatedAt: new Date(),
      },
    });
    await storage.saveThread({
      thread: {
        id: threadB,
        resourceId,
        title: 'Thread B',
        metadata: {},
        createdAt: new Date(),
        updatedAt: new Date(),
      },
    });
  });

  it('should return undefined when no other threads have messages', async () => {
    const om = createOM(storage, { scope: 'resource' });
    const result = await om.getOtherThreadsContext(resourceId, threadA);

    // No messages on threadB, so nothing to return
    expect(result).toBeUndefined();
  });

  it('should return context from other threads with messages', async () => {
    const om = createOM(storage, { scope: 'resource' });

    // Add messages to threadB
    await storage.saveMessages({
      messages: createBulkMessages(5, threadB),
    });

    const result = await om.getOtherThreadsContext(resourceId, threadA);
    // Should contain formatted messages from threadB
    if (result) {
      expect(typeof result).toBe('string');
      expect(result.length).toBeGreaterThan(0);
    }
  });

  it('should exclude working memory state signals from other-thread context', async () => {
    const om = createOM(storage, { scope: 'resource' });
    const userMessage = { ...createTestMessage('Sibling user message', 'user', 'thread-b-user'), threadId: threadB };
    const workingMemorySignal = {
      ...createWorkingMemoryStateSignal('thread-b-working-memory'),
      threadId: threadB,
    };

    await storage.saveMessages({ messages: [userMessage, workingMemorySignal] });

    const result = await om.getOtherThreadsContext(resourceId, threadA);

    expect(result).toContain('Sibling user message');
    expect(result).not.toContain('responseFormat: format-a; format-b');
  });

  it("should exclude OM's own state signals from other-thread context but keep other state lanes", async () => {
    const om = createOM(storage, { scope: 'resource' });
    await storage.saveMessages({
      messages: [
        { ...createTestMessage('Sibling user message', 'user', 'thread-b-user'), threadId: threadB },
        { ...createStateSignal('thread-b-om', 'observational-memory', 'OM current task: ship it'), threadId: threadB },
        { ...createStateSignal('thread-b-browser', 'browser', 'Browser on example.com'), threadId: threadB },
      ],
    });

    const result = await om.getOtherThreadsContext(resourceId, threadA);

    expect(result).toContain('Sibling user message');
    expect(result).toContain('Browser on example.com');
    expect(result).not.toContain('OM current task: ship it');
  });

  it('falls back to the OM record lastObservedAt when sibling thread metadata is missing', async () => {
    const om = createOM(storage, { scope: 'resource' });
    const record = await om.getOrCreateRecord(threadA, resourceId);
    const lastObservedAt = new Date('2026-04-16T15:00:00.000Z');

    await storage.updateActiveObservations({
      id: record.id,
      observations: 'Existing resource observations',
      tokenCount: 10,
      lastObservedAt,
    });

    await storage.saveMessages({
      messages: [
        createTestMessage('Older sibling message', 'user', 'thread-b-old', new Date('2026-04-16T14:59:59.000Z')),
        createTestMessage('New sibling message', 'assistant', 'thread-b-new', new Date('2026-04-16T15:00:01.000Z')),
      ].map(message => ({ ...message, threadId: threadB })),
    });

    const result = await om.getOtherThreadsContext(resourceId, threadA);

    expect(result).toContain('New sibling message');
    expect(result).not.toContain('Older sibling message');
  });
});

describe('resource-scoped observation with more threads than one storage page', () => {
  const resourceId = 'resource-many';
  const threadCount = 150;
  let storage: InMemoryMemory;

  beforeEach(async () => {
    storage = createInMemoryStorage();
    for (let i = 0; i < threadCount; i++) {
      const createdAt = new Date(Date.UTC(2026, 0, 1, 0, 0, i));
      await storage.saveThread({
        thread: { id: `thread-${i}`, resourceId, title: `Thread ${i}`, metadata: {}, createdAt, updatedAt: createdAt },
      });
    }
  });

  function spyReads() {
    const listThreads = vi.spyOn(storage, 'listThreads');
    const listMessages = vi.spyOn(storage, 'listMessages');
    return {
      unboundedThreadLists: () => listThreads.mock.calls.filter(([args]) => args.perPage === false).length,
      messageReads: () => listMessages.mock.calls.length,
    };
  }

  it('lists one page of sibling threads for other-thread context', async () => {
    const om = createOM(storage, { scope: 'resource' });
    const reads = spyReads();

    await om.getOtherThreadsContext(resourceId, 'thread-0');

    expect(reads.unboundedThreadLists()).toBe(0);
    expect(reads.messageReads()).toBeLessThanOrEqual(100);
  });

  it('prepares a resource observation from one page of threads', async () => {
    const om = createOM(storage, { scope: 'resource' });
    const record = await om.getOrCreateRecord('thread-0', resourceId);
    const strategy = ObservationStrategy.create(om, { record, threadId: 'thread-0', resourceId, messages: [] });
    const reads = spyReads();

    await strategy.prepare();

    expect(reads.unboundedThreadLists()).toBe(0);
    expect(reads.messageReads()).toBeLessThanOrEqual(100);
  });

  it('loads unobserved resource messages without listing every thread', async () => {
    const om = createOM(storage, { scope: 'resource' });
    await om.getOrCreateRecord('thread-0', resourceId);
    const reads = spyReads();

    await om.loadUnobservedMessages({ threadId: 'thread-0', resourceId });

    expect(reads.unboundedThreadLists()).toBe(0);
  });

  it('still loads the current thread when a branched resource has more threads than one page', async () => {
    await storage.saveThread({
      thread: {
        id: 'branch-1',
        resourceId,
        title: 'Branch',
        metadata: {
          [MASTRA_THREAD_BRANCH_METADATA_KEY]: {
            parentThreadId: 'thread-149',
            branchPointMessageId: 'fork-point',
            branchPointCreatedAt: '2026-01-02T00:00:00.000Z',
            branchCreatedAt: '2026-01-02T00:00:01.000Z',
            state: 'ready',
          },
          [MASTRA_THREAD_BRANCH_PARENT_METADATA_KEY]: 'thread-149',
          [MASTRA_THREAD_BRANCH_STATE_METADATA_KEY]: 'ready',
        },
        createdAt: new Date('2026-01-02T00:00:01.000Z'),
        updatedAt: new Date('2026-01-02T00:00:01.000Z'),
      },
    });
    await storage.saveMessages({
      messages: [
        {
          ...createTestMessage('Oldest thread message', 'user', 'thread-0-new', new Date('2026-01-03T00:00:00.000Z')),
          threadId: 'thread-0',
          resourceId,
        },
      ],
    });
    const om = createOM(storage, { scope: 'resource' });
    await om.getOrCreateRecord('thread-0', resourceId);

    const messages = await om.loadUnobservedMessages({ threadId: 'thread-0', resourceId });

    expect(messages.map(message => message.id)).toContain('thread-0-new');
  });
});

// =============================================================================
// Token counting integration
// =============================================================================

describe('token counting methods', () => {
  let om: ObservationalMemory;

  beforeEach(() => {
    const storage = createInMemoryStorage();
    om = createOM(storage);
  });

  it('getTokenCounter should count tokens in strings', () => {
    const count = om.getTokenCounter().countString('Hello, this is a test string for token counting.');
    expect(count).toBeGreaterThan(0);
    expect(Number.isInteger(count)).toBe(true);
  });

  it('getTokenCounter should return 0 for empty string', () => {
    expect(om.getTokenCounter().countString('')).toBe(0);
  });

  it('getTokenCounter should count tokens in messages', () => {
    const messages = [createTestMessage('Hello world', 'user'), createTestMessage('Hi there', 'assistant')];
    const count = om.getTokenCounter().countMessages(messages);
    expect(count).toBeGreaterThan(0);
  });

  it('getTokenCounter async should return consistent results', async () => {
    const messages = [createTestMessage('Hello world', 'user')];
    const sync = om.getTokenCounter().countMessages(messages);
    const asyncCount = await om.getTokenCounter().countMessagesAsync(messages);

    // Async may be slightly different due to image probing, but for text-only they should match
    expect(asyncCount).toBe(sync);
  });
});

// =============================================================================
// Method interaction patterns (derived from processor & AI SDK usage)
// =============================================================================

describe('getStatus → observe interaction', () => {
  let storage: InMemoryMemory;
  let om: ObservationalMemory;
  const threadId = 'status-observe-thread';

  beforeEach(() => {
    storage = createInMemoryStorage();
    om = createOM(storage);
  });

  it('getStatus.shouldObserve=true → observe() succeeds → getStatus.shouldObserve=false', async () => {
    await storage.saveMessages({ messages: createBulkMessages(10, threadId) });

    const before = await om.getStatus({ threadId });
    expect(before.shouldObserve).toBe(true);

    const result = await om.observe({ threadId });
    expect(result.observed).toBe(true);

    const after = await om.getStatus({ threadId });
    expect(after.shouldObserve).toBe(false);
    expect(after.pendingTokens).toBe(0);
  });

  it('getStatus.shouldObserve=false → observe() skips', async () => {
    await storage.saveMessages({ messages: [{ ...createTestMessage('Hi'), threadId }] });

    const status = await om.getStatus({ threadId });
    expect(status.shouldObserve).toBe(false);

    const result = await om.observe({ threadId });
    expect(result.observed).toBe(false);
  });

  it('getStatus reflects new messages added after observation', async () => {
    await storage.saveMessages({ messages: createBulkMessages(10, threadId) });
    await om.observe({ threadId });

    // No new messages → shouldObserve false
    const s1 = await om.getStatus({ threadId });
    expect(s1.shouldObserve).toBe(false);

    // Add more messages → shouldObserve true again
    const newMsgs = createBulkMessages(10, threadId, Date.now() + 100_000).map((m, i) => ({
      ...m,
      id: `${threadId}-post-${i}`,
    }));
    await storage.saveMessages({ messages: newMsgs });

    const s2 = await om.getStatus({ threadId });
    expect(s2.shouldObserve).toBe(true);
  });
});

describe('getStatus → buffer → getStatus shows chunk progression', () => {
  let storage: InMemoryMemory;
  const threadId = 'status-buffer-thread';

  beforeEach(() => {
    storage = createInMemoryStorage();
  });

  it('bufferedChunkCount increases after buffer()', async () => {
    // 10 messages at ~50 tokens each = ~500 tokens. bufferTokens 0.05 of 2000 = 100-token interval.
    const om = createOM(storage, { messageTokens: 2000, bufferTokens: 0.05 });
    await storage.saveMessages({ messages: createBulkMessages(10, threadId) });

    const before = await om.getStatus({ threadId });
    expect(before.bufferedChunkCount).toBe(0);
    expect(before.canActivate).toBe(false);

    await om.buffer({ threadId });

    const after = await om.getStatus({ threadId });
    expect(after.bufferedChunkCount).toBeGreaterThan(0);
    expect(after.canActivate).toBe(true);
    expect(after.bufferedChunkTokens).toBeGreaterThan(0);
  });

  it('canActivate resets to false after activate()', async () => {
    const om = createOM(storage, { messageTokens: 2000, bufferTokens: 0.05 });
    await storage.saveMessages({ messages: createBulkMessages(10, threadId) });

    await om.buffer({ threadId });
    const mid = await om.getStatus({ threadId });
    expect(mid.canActivate).toBe(true);

    await om.activate({ threadId });
    const after = await om.getStatus({ threadId });
    expect(after.canActivate).toBe(false);
    expect(after.bufferedChunkCount).toBe(0);
  });
});

describe('cursor-based observation tracking (lastObservedAt)', () => {
  let storage: InMemoryMemory;
  let om: ObservationalMemory;
  const threadId = 'cursor-thread';

  beforeEach(() => {
    storage = createInMemoryStorage();
    om = createOM(storage);
  });

  it('observe sets lastObservedAt on the record', async () => {
    await storage.saveMessages({ messages: createBulkMessages(10, threadId) });

    const before = await om.getOrCreateRecord(threadId);
    expect(before.lastObservedAt).toBeFalsy();

    await om.observe({ threadId });

    const after = (await om.getRecord(threadId))!;
    expect(after.lastObservedAt).toBeTruthy();
  });

  it('second observe only sees messages newer than lastObservedAt', async () => {
    // First batch of messages
    const batch1 = createBulkMessages(10, threadId, Date.now() - 20_000);
    await storage.saveMessages({ messages: batch1 });

    const first = await om.observe({ threadId });
    expect(first.observed).toBe(true);
    const lastObserved = (await om.getRecord(threadId))!.lastObservedAt;
    expect(lastObserved).toBeTruthy();

    // Add second batch with later timestamps
    const batch2 = createBulkMessages(10, threadId, Date.now() + 10_000).map((m, i) => ({
      ...m,
      id: `${threadId}-batch2-${i}`,
    }));
    await storage.saveMessages({ messages: batch2 });

    const second = await om.observe({ threadId });
    expect(second.observed).toBe(true);

    // lastObservedAt should have advanced
    const afterSecond = (await om.getRecord(threadId))!;
    expect(new Date(afterSecond.lastObservedAt!).getTime()).toBeGreaterThan(new Date(lastObserved!).getTime());
  });

  it('observe with same messages (no new ones) returns observed=false', async () => {
    const messages = createBulkMessages(10, threadId);
    await storage.saveMessages({ messages });

    const r1 = await om.observe({ threadId });
    expect(r1.observed).toBe(true);

    // Same messages, no new additions — cursor prevents re-observation
    const r2 = await om.observe({ threadId });
    expect(r2.observed).toBe(false);
  });
});

describe('buffer → activate → observe flow', () => {
  let storage: InMemoryMemory;
  const threadId = 'bao-thread';

  beforeEach(() => {
    storage = createInMemoryStorage();
  });

  it('buffer stores chunks, activate merges them, then observe works on new messages', async () => {
    const om = createOM(storage, { messageTokens: 5000, bufferTokens: 0.1 });

    // Phase 1: buffer some messages
    const batch1 = createBulkMessages(5, threadId, Date.now() - 10_000);
    await storage.saveMessages({ messages: batch1 });
    const bufResult = await om.buffer({ threadId });

    if (!bufResult.buffered) return; // Skip if buffer conditions not met

    // Phase 2: activate
    const actResult = await om.activate({ threadId });
    expect(actResult.activated).toBe(true);
    expect(actResult.record.activeObservations).toBeTruthy();

    // Phase 3: add more messages and observe
    const batch2 = createBulkMessages(20, threadId, Date.now() + 10_000).map((m, i) => ({
      ...m,
      id: `${threadId}-b2-${i}`,
    }));
    await storage.saveMessages({ messages: batch2 });

    const obsResult = await om.observe({ threadId });
    // Whether it observes depends on threshold, but it shouldn't error
    expect(obsResult.record).toBeTruthy();
    // Observations from activation should still be there (potentially updated by observe)
    expect(obsResult.record.activeObservations).toBeTruthy();
  });

  it('activate returns activatedMessageIds from buffered chunks', async () => {
    const om = createOM(storage, { messageTokens: 5000, bufferTokens: 0.1 });
    await storage.saveMessages({ messages: createBulkMessages(5, threadId) });

    await om.buffer({ threadId });
    const result = await om.activate({ threadId });

    if (result.activated && result.activatedMessageIds) {
      expect(Array.isArray(result.activatedMessageIds)).toBe(true);
      // These IDs should correspond to messages that were in the buffered chunk
    }
  });
});

describe('observe → reflect → getHistory flow', () => {
  let storage: InMemoryMemory;
  const threadId = 'orf-thread';

  beforeEach(() => {
    storage = createInMemoryStorage();
  });

  it('observe produces observations, reflect condenses them, history tracks both generations', async () => {
    const om = createOM(storage, { observationTokens: 50_000 });
    await storage.saveMessages({ messages: createBulkMessages(10, threadId) });

    // Step 1: observe
    const obsResult = await om.observe({ threadId });
    expect(obsResult.observed).toBe(true);

    const genBefore = obsResult.record.generationCount;

    // Step 2: reflect
    const refResult = await om.reflect(threadId);
    expect(refResult.reflected).toBe(true);
    expect(refResult.record.generationCount).toBe(genBefore + 1);

    // Step 3: history has both generations
    const history = await om.getHistory(threadId);
    expect(history.length).toBe(2);

    // The active record should now have reflected observations
    const current = (await om.getRecord(threadId))!;
    expect(current.activeObservations).toBeTruthy();
    expect(current.generationCount).toBe(genBefore + 1);
  });

  it('buildContextSystemMessage works with reflected record', async () => {
    const om = createOM(storage, { observationTokens: 50_000 });
    await storage.saveMessages({ messages: createBulkMessages(10, threadId) });
    await om.observe({ threadId });
    await om.reflect(threadId);

    const record = (await om.getRecord(threadId))!;
    const sysMsg = await om.buildContextSystemMessage({ threadId, record });
    expect(sysMsg).toBeTruthy();
    // System message should contain the reflected observations
    expect(sysMsg).toContain('observations');
  });
});

describe('observation auto-triggers reflection when threshold exceeded', () => {
  let storage: InMemoryMemory;
  const threadId = 'autoref-thread';

  beforeEach(() => {
    storage = createInMemoryStorage();
  });

  it('observe() returns reflected=true when observation tokens exceed reflection threshold', async () => {
    // Very low reflection threshold to guarantee trigger
    const om = createOM(storage, { observationTokens: 5 });
    await storage.saveMessages({ messages: createBulkMessages(10, threadId) });

    const result = await om.observe({ threadId });
    expect(result.observed).toBe(true);
    expect(result.reflected).toBe(true);
    expect(result.record.generationCount).toBeGreaterThan(0);
  });

  it('observe() returns reflected=false when observation tokens are below reflection threshold', async () => {
    const om = createOM(storage, { observationTokens: 100_000 });
    await storage.saveMessages({ messages: createBulkMessages(10, threadId) });

    const result = await om.observe({ threadId });
    expect(result.observed).toBe(true);
    expect(result.reflected).toBe(false);
    expect(result.record.generationCount).toBe(0);
  });
});

describe('getStatus shouldBuffer vs shouldObserve boundary', () => {
  let storage: InMemoryMemory;
  const threadId = 'boundary-thread';

  beforeEach(() => {
    storage = createInMemoryStorage();
  });

  it('shouldBuffer and shouldObserve should be mutually exclusive', async () => {
    // With async buffering enabled, buffer is below threshold, observe is at/above
    const om = createOM(storage, { messageTokens: 500, bufferTokens: 0.2 });
    await storage.saveMessages({ messages: createBulkMessages(3, threadId) });

    const status = await om.getStatus({ threadId });
    // They should never both be true simultaneously
    if (status.shouldObserve) {
      expect(status.shouldBuffer).toBe(false);
    }
  });

  it('shouldObserve=true implies pendingTokens >= threshold', async () => {
    const om = createOM(storage);
    await storage.saveMessages({ messages: createBulkMessages(10, threadId) });

    const status = await om.getStatus({ threadId });
    if (status.shouldObserve) {
      expect(status.pendingTokens).toBeGreaterThanOrEqual(status.threshold);
    }
  });

  it('shouldBuffer=false when async buffering is disabled', async () => {
    const om = createOM(storage, { bufferTokens: false });
    await storage.saveMessages({ messages: createBulkMessages(3, threadId) });

    const status = await om.getStatus({ threadId });
    expect(status.shouldBuffer).toBe(false);
  });
});

describe('getUnobservedMessages filtering', () => {
  let storage: InMemoryMemory;
  const threadId = 'unobs-thread';

  beforeEach(() => {
    storage = createInMemoryStorage();
  });

  it('should return all messages when no prior observation exists', async () => {
    const om = createOM(storage);
    const record = await om.getOrCreateRecord(threadId);
    const messages = createBulkMessages(5, threadId);

    const unobserved = om.getUnobservedMessages(messages, record);
    expect(unobserved.length).toBe(5);
  });

  it('should exclude working memory state signals while preserving ordinary messages and signals', async () => {
    const om = createOM(storage);
    const record = await om.getOrCreateRecord(threadId);
    const workingMemorySignal = createWorkingMemoryStateSignal('working-memory-signal');
    const notificationSignal = createWorkingMemoryStateSignal('notification-signal');
    notificationSignal.type = 'notification';
    notificationSignal.content.metadata!.signal = {
      id: 'notification-signal',
      type: 'notification',
      tagName: 'notification',
      createdAt: new Date().toISOString(),
    };
    const messages = [createTestMessage('User message', 'user', 'user-1'), workingMemorySignal, notificationSignal];

    const unobserved = om.getUnobservedMessages(messages, record);

    expect(unobserved.map(message => message.id)).toEqual(['user-1', 'notification-signal']);
  });

  // OM sends its extracted values as this lane; observing it would feed the Observer its own output.
  it("should exclude OM's own state signals but keep other state lanes", async () => {
    const om = createOM(storage);
    const record = await om.getOrCreateRecord(threadId);
    const messages = [
      createTestMessage('User message', 'user', 'user-1'),
      createStateSignal('om-signal', 'observational-memory', 'OM current task: ship it'),
      createStateSignal('browser-signal', 'browser', 'Browser on example.com'),
    ];

    const unobserved = om.getUnobservedMessages(messages, record);

    expect(unobserved.map(message => message.id)).toEqual(['user-1', 'browser-signal']);
  });

  it("should exclude OM's own state signals when loading messages from storage", async () => {
    const om = createOM(storage);
    const base = Date.now() - 10_000;
    await storage.saveMessages({
      messages: [
        { ...createTestMessage('User message', 'user', 'stored-user-1', new Date(base)), threadId },
        { ...createStateSignal('stored-om', 'observational-memory', 'OM task', new Date(base + 1000)), threadId },
        { ...createStateSignal('stored-browser', 'browser', 'Browser', new Date(base + 2000)), threadId },
      ],
    });

    const loaded = await (om as any).loadMessagesFromStorage(threadId, undefined);

    expect(loaded.map((message: MastraDBMessage) => message.id)).toEqual(['stored-user-1', 'stored-browser']);
  });

  it('should exclude working memory state signals when loading messages from storage', async () => {
    const om = createOM(storage);
    const base = Date.now() - 10_000;
    await storage.saveMessages({
      messages: [
        { ...createTestMessage('User message', 'user', 'stored-user-1', new Date(base)), threadId },
        { ...createWorkingMemoryStateSignal('stored-working-memory-signal', new Date(base + 1000)), threadId },
      ],
    });

    const loaded = await (om as any).loadMessagesFromStorage(threadId, undefined);

    expect(loaded.map((message: MastraDBMessage) => message.id)).toEqual(['stored-user-1']);
  });

  it('should filter messages whose IDs are in observedMessageIds', async () => {
    const om = createOM(storage);
    const messages = createBulkMessages(5, threadId);

    // Simulate a record that has observed the first 3 messages
    const record = await om.getOrCreateRecord(threadId);
    const observedIds = messages.slice(0, 3).map(m => m.id);
    (record as any).observedMessageIds = observedIds;

    const unobserved = om.getUnobservedMessages(messages, record);
    expect(unobserved.length).toBe(2);
  });

  it('should filter messages older than lastObservedAt cursor', async () => {
    const om = createOM(storage);
    // Messages at: base, base+1s, base+2s, base+3s, base+4s
    const base = Date.now() - 10_000;
    const messages = createBulkMessages(5, threadId, base);

    // Simulate a record with lastObservedAt set between message 2 and 3
    const record = await om.getOrCreateRecord(threadId);
    // Set cursor to just after message index 2 (base + 2000ms)
    (record as any).lastObservedAt = new Date(base + 2500);

    const unobserved = om.getUnobservedMessages(messages, record);
    // Messages at base+3000 and base+4000 should pass the > check
    expect(unobserved.length).toBe(2);
  });
});

describe('sealMessagesForBuffering', () => {
  let om: ObservationalMemory;

  beforeEach(() => {
    const storage = createInMemoryStorage();
    om = createOM(storage, { messageTokens: 500, bufferTokens: 0.2 });
  });

  it('should set sealed metadata on messages with parts', () => {
    const messages: MastraDBMessage[] = [
      {
        ...createTestMessage('Hello', 'user', 'msg-1'),
        content: {
          format: 2,
          parts: [{ type: 'text', text: 'Hello' }],
        } as MastraMessageContentV2,
      },
    ];

    om.sealMessagesForBuffering(messages);

    // Message-level sealed flag is on content.metadata.mastra.sealed
    const contentMeta = (messages[0]!.content as any).metadata?.mastra;
    expect(contentMeta?.sealed).toBe(true);

    // Last part gets sealedAt timestamp on part.metadata.mastra.sealedAt
    const lastPart = (messages[0]!.content as MastraMessageContentV2).parts.at(-1) as any;
    expect(lastPart.metadata?.mastra?.sealedAt).toBeGreaterThan(0);
  });

  it('should not throw on messages without parts', () => {
    const messages: MastraDBMessage[] = [
      {
        id: 'msg-noparts',
        role: 'user',
        content: 'plain string content' as any,
        type: 'text',
        createdAt: new Date(),
      },
    ];

    // Should not throw
    expect(() => om.sealMessagesForBuffering(messages)).not.toThrow();
  });
});

describe('multi-turn AI SDK patterns (direct OM usage)', () => {
  let storage: InMemoryMemory;
  let om: ObservationalMemory;
  const threadId = 'aisdk-pattern-thread';

  beforeEach(() => {
    storage = createInMemoryStorage();
    om = createOM(storage);
  });

  it('pattern: getRecord → buildContextSystemMessage → observe → getRecord', async () => {
    // Turn 1: seed and observe
    await storage.saveMessages({ messages: createBulkMessages(10, threadId) });
    await om.observe({ threadId });

    // Turn 2: load context, then observe new messages
    const record = (await om.getRecord(threadId))!;
    expect(record.activeObservations).toBeTruthy();

    const systemMessage = await om.buildContextSystemMessage({ threadId, record });
    expect(systemMessage).toBeTruthy();

    // Simulate new user/assistant messages
    const newMsgs = createBulkMessages(10, threadId, Date.now() + 100_000).map((m, i) => ({
      ...m,
      id: `${threadId}-turn2-${i}`,
    }));
    await storage.saveMessages({ messages: newMsgs });

    // Observe again
    const result = await om.observe({ threadId });
    expect(result.observed).toBe(true);

    // Updated record
    const updated = (await om.getRecord(threadId))!;
    expect(updated.activeObservations).toBeTruthy();
  });

  it('pattern: getStatus → conditional buffer/observe branching', async () => {
    // Use higher threshold so we can test buffer path
    const bufOm = createOM(storage, { messageTokens: 2000, bufferTokens: 0.2 });
    await storage.saveMessages({ messages: createBulkMessages(5, threadId) });

    const status = await bufOm.getStatus({ threadId });

    if (status.shouldObserve) {
      const result = await bufOm.observe({ threadId });
      expect(result.observed).toBe(true);
    } else if (status.shouldBuffer) {
      const result = await bufOm.buffer({ threadId });
      expect(result.buffered).toBe(true);
    }

    // Either path should leave the record in a consistent state
    const record = await bufOm.getOrCreateRecord(threadId);
    expect(record).toBeTruthy();
  });

  it('pattern: getStatus → canActivate → activate → buildContextSystemMessage', async () => {
    const bufOm = createOM(storage, { messageTokens: 5000, bufferTokens: 0.1 });
    await storage.saveMessages({ messages: createBulkMessages(5, threadId) });

    // Buffer first
    await bufOm.buffer({ threadId });

    // Check and activate
    const status = await bufOm.getStatus({ threadId });
    if (status.canActivate) {
      const actResult = await bufOm.activate({ threadId });
      expect(actResult.activated).toBe(true);

      // Build context from activated observations
      const record = (await bufOm.getRecord(threadId))!;
      const sysMsg = await bufOm.buildContextSystemMessage({ threadId, record });
      expect(sysMsg).toBeTruthy();
      expect(sysMsg).toContain('observations');
    }
  });
});

describe('observation with different message volumes', () => {
  let storage: InMemoryMemory;
  const threadId = 'volume-thread';

  beforeEach(() => {
    storage = createInMemoryStorage();
  });

  it('should observe with exactly enough messages to cross threshold', async () => {
    // Use higher threshold and add messages incrementally until we cross it
    const om = createOM(storage, { messageTokens: 200 });

    // Start with messages that might be near threshold
    await storage.saveMessages({
      messages: createBulkMessages(5, threadId),
    });

    const status = await om.getStatus({ threadId });

    if (status.shouldObserve) {
      const result = await om.observe({ threadId });
      expect(result.observed).toBe(true);
    } else {
      // Add more messages to cross
      const more = createBulkMessages(10, threadId, Date.now() + 10_000).map((m, i) => ({
        ...m,
        id: `${threadId}-more-${i}`,
      }));
      await storage.saveMessages({ messages: more });

      const result = await om.observe({ threadId });
      expect(result.observed).toBe(true);
    }
  });

  it('should handle very large message sets without error', async () => {
    const om = createOM(storage, { messageTokens: 100 });
    await storage.saveMessages({ messages: createBulkMessages(50, threadId) });

    const result = await om.observe({ threadId });
    expect(result.observed).toBe(true);
    expect(result.record.activeObservations).toBeTruthy();
  });

  it('should handle single-message conversations', async () => {
    const om = createOM(storage, { messageTokens: 10_000 });
    await storage.saveMessages({ messages: [{ ...createTestMessage('Hello'), threadId }] });

    const result = await om.observe({ threadId });
    expect(result.observed).toBe(false); // Below threshold
  });
});

describe('full async buffering flow', () => {
  let storage: InMemoryMemory;
  const threadId = 'full-async-thread';

  beforeEach(() => {
    storage = createInMemoryStorage();
  });

  it('buffer → add more messages → buffer again → activate merges all chunks', async () => {
    const om = createOM(storage, { messageTokens: 10_000, bufferTokens: 0.05 });

    // First batch + buffer
    const batch1 = createBulkMessages(5, threadId, Date.now() - 20_000);
    await storage.saveMessages({ messages: batch1 });
    const r1 = await om.buffer({ threadId });

    // Second batch + buffer
    const batch2 = createBulkMessages(5, threadId, Date.now() + 10_000).map((m, i) => ({
      ...m,
      id: `${threadId}-b2-${i}`,
    }));
    await storage.saveMessages({ messages: batch2 });
    const r2 = await om.buffer({ threadId });

    if (r1.buffered && r2.buffered) {
      const status = await om.getStatus({ threadId });
      expect(status.bufferedChunkCount).toBeGreaterThanOrEqual(2);

      // Activate merges all
      const actResult = await om.activate({ threadId });
      expect(actResult.activated).toBe(true);
      expect(actResult.record.activeObservations).toBeTruthy();

      // All chunks consumed
      const afterStatus = await om.getStatus({ threadId });
      expect(afterStatus.bufferedChunkCount).toBe(0);
    }
  });

  it('buffer → activate → reflect completes the full lifecycle', async () => {
    const om = createOM(storage, { messageTokens: 2000, bufferTokens: 0.05, observationTokens: 5 });

    await storage.saveMessages({ messages: createBulkMessages(10, threadId) });
    const bufResult = await om.buffer({ threadId });

    if (!bufResult.buffered) {
      // If buffer didn't fire (threshold math), skip
      return;
    }

    const actResult = await om.activate({ threadId });
    expect(actResult.activated).toBe(true);
    expect(actResult.record.activeObservations).toBeTruthy();

    // Reflect
    const refResult = await om.reflect(threadId);
    expect(refResult.reflected).toBe(true);

    // History shows both observation + reflection generations
    const history = await om.getHistory(threadId);
    expect(history.length).toBeGreaterThanOrEqual(2);
  });
});

describe('getStatus', () => {
  let storage: InMemoryMemory;
  let om: ObservationalMemory;
  const threadId = 'obs-status-thread';

  beforeEach(() => {
    storage = createInMemoryStorage();
    om = createOM(storage);
  });

  it('should return observation status with all expected fields', async () => {
    const messages = createBulkMessages(10, threadId);
    const status = await om.getStatus({
      threadId,
      messages,
    });

    expect(status.record).toBeTruthy();
    expect(typeof status.pendingTokens).toBe('number');
    expect(typeof status.threshold).toBe('number');
    expect(typeof status.shouldObserve).toBe('boolean');
    expect(typeof status.shouldBuffer).toBe('boolean');
    expect(typeof status.shouldReflect).toBe('boolean');
    expect(typeof status.scope).toBe('string');
    expect(typeof status.canActivate).toBe('boolean');
    expect(typeof status.asyncObservationEnabled).toBe('boolean');
  });

  it('should report shouldObserve=true when messages exceed threshold', async () => {
    const messages = createBulkMessages(10, threadId);
    const status = await om.getStatus({
      threadId,
      messages,
    });

    expect(status.shouldObserve).toBe(true);
    expect(status.pendingTokens).toBeGreaterThanOrEqual(status.threshold);
  });
});

describe('setPendingMessageTokens (via storage)', () => {
  let storage: InMemoryMemory;
  let om: ObservationalMemory;
  const threadId = 'pending-tokens-thread';

  beforeEach(() => {
    storage = createInMemoryStorage();
    om = createOM(storage);
  });

  it('should persist pending token count to the record', async () => {
    const record = await om.getOrCreateRecord(threadId);
    await om.getStorage().setPendingMessageTokens(record.id, 5000);

    const updated = (await om.getRecord(threadId))!;
    expect(updated.pendingMessageTokens).toBe(5000);
  });

  it('should update pending tokens on successive calls', async () => {
    const record = await om.getOrCreateRecord(threadId);
    await om.getStorage().setPendingMessageTokens(record.id, 3000);
    await om.getStorage().setPendingMessageTokens(record.id, 7000);

    const updated = (await om.getRecord(threadId))!;
    expect(updated.pendingMessageTokens).toBe(7000);
  });
});

// =============================================================================
// Per-record config overrides (_overrides)
// =============================================================================

describe('per-record config overrides', () => {
  let storage: InMemoryMemory;
  const threadId = 'override-thread';

  beforeEach(() => {
    storage = createInMemoryStorage();
  });

  it('uses instance-level messageTokens when record has no _overrides', async () => {
    const om = createOM(storage, { messageTokens: 500 });
    await storage.saveMessages({ messages: createBulkMessages(20, threadId) });

    const status = await om.getStatus({ threadId });
    // threshold should reflect the instance-level 500
    expect(status.threshold).toBe(500);
  });

  it('ignores the initial config snapshot (not under _overrides)', async () => {
    // Instance-level: 500 tokens
    const om = createOM(storage, { messageTokens: 500 });
    await storage.saveMessages({ messages: createBulkMessages(20, threadId) });

    // getOrCreateRecord writes observation.messageTokens=500 into record.config
    const record = await om.getOrCreateRecord(threadId);
    expect(record.config).toBeTruthy();
    // The snapshot config should NOT be treated as an override
    const status = await om.getStatus({ threadId });
    expect(status.threshold).toBe(500);
  });

  it('applies _overrides.observation.messageTokens when set', async () => {
    const om = createOM(storage, { messageTokens: 500 });
    await storage.saveMessages({ messages: createBulkMessages(20, threadId) });

    // Create the record first
    const record = await om.getOrCreateRecord(threadId);

    // Manually set _overrides on the record config (simulating what updateObservationalMemoryConfig would do)
    const existingConfig = record.config as Record<string, unknown>;
    record.config = {
      ...existingConfig,
      _overrides: {
        observation: { messageTokens: 2000 },
      },
    };

    // The record object is shared in InMemory storage, so the mutation above
    // is visible to getStatus() which re-reads from the same reference.
    const status = await om.getStatus({ threadId });
    expect(status.threshold).toBe(2000);
  });

  it('applies _overrides.reflection.observationTokens when set', async () => {
    const om = createOM(storage, { messageTokens: 100, observationTokens: 10_000 });
    await storage.saveMessages({ messages: createBulkMessages(20, threadId) });

    const record = await om.getOrCreateRecord(threadId);

    // Set override to a lower reflection threshold
    const existingConfig = record.config as Record<string, unknown>;
    record.config = {
      ...existingConfig,
      _overrides: {
        reflection: { observationTokens: 5_000 },
      },
    };

    const status = await om.getStatus({ threadId });
    // Reflection threshold should now be 5000 instead of 10000
    // shouldReflect checks: currentObservationTokens >= reflectThreshold
    // With 0 observation tokens, shouldReflect should be false regardless
    expect(status.shouldReflect).toBe(false);
  });

  it('clamps observation override below bufferTokens to instance default', async () => {
    // bufferTokens=200 means messageTokens override must be > 200
    const om = createOM(storage, { messageTokens: 500, bufferTokens: 200 });
    await storage.saveMessages({ messages: createBulkMessages(20, threadId) });

    const record = await om.getOrCreateRecord(threadId);

    // Set override below bufferTokens — should be clamped
    const existingConfig = record.config as Record<string, unknown>;
    record.config = {
      ...existingConfig,
      _overrides: {
        observation: { messageTokens: 100 }, // Below bufferTokens of 200
      },
    };

    const status = await om.getStatus({ threadId });
    // Should fall back to instance-level 500, not the 100 override
    expect(status.threshold).toBe(500);
  });

  it('falls back to instance-level config when _overrides is empty', async () => {
    const om = createOM(storage, { messageTokens: 500 });
    await storage.saveMessages({ messages: createBulkMessages(20, threadId) });

    const record = await om.getOrCreateRecord(threadId);

    // Set empty _overrides
    const existingConfig = record.config as Record<string, unknown>;
    record.config = {
      ...existingConfig,
      _overrides: {},
    };

    const status = await om.getStatus({ threadId });
    expect(status.threshold).toBe(500);
  });
});

// =============================================================================
// updateRecordConfig()
// =============================================================================

describe('updateRecordConfig()', () => {
  let storage: InMemoryMemory;
  let om: ObservationalMemory;
  const threadId = 'config-update-thread';

  beforeEach(() => {
    storage = createInMemoryStorage();
    om = createOM(storage, { messageTokens: 100 });
  });

  it('should store observation config override under _overrides', async () => {
    await om.getOrCreateRecord(threadId);

    await om.updateRecordConfig(threadId, undefined, {
      observation: { messageTokens: 2000 },
    });

    const record = (await om.getRecord(threadId))!;
    expect((record.config as any)._overrides.observation.messageTokens).toBe(2000);
  });

  it('should store reflection config override under _overrides', async () => {
    await om.getOrCreateRecord(threadId);

    await om.updateRecordConfig(threadId, undefined, {
      reflection: { observationTokens: 8000 },
    });

    const record = (await om.getRecord(threadId))!;
    expect((record.config as any)._overrides.reflection.observationTokens).toBe(8000);
  });

  it('should merge both observation and reflection overrides at once', async () => {
    await om.getOrCreateRecord(threadId);

    await om.updateRecordConfig(threadId, undefined, {
      observation: { messageTokens: 3000 },
      reflection: { observationTokens: 9000 },
    });

    const record = (await om.getRecord(threadId))!;
    expect((record.config as any)._overrides.observation.messageTokens).toBe(3000);
    expect((record.config as any)._overrides.reflection.observationTokens).toBe(9000);
  });

  it('should apply successive updates incrementally', async () => {
    await om.getOrCreateRecord(threadId);

    await om.updateRecordConfig(threadId, undefined, {
      observation: { messageTokens: 1000 },
    });
    await om.updateRecordConfig(threadId, undefined, {
      reflection: { observationTokens: 5000 },
    });

    const record = (await om.getRecord(threadId))!;
    // Both updates should be present under _overrides
    expect((record.config as any)._overrides.observation.messageTokens).toBe(1000);
    expect((record.config as any)._overrides.reflection.observationTokens).toBe(5000);
  });

  it('should throw when no record exists for the thread', async () => {
    await expect(
      om.updateRecordConfig('nonexistent-thread', undefined, { observation: { messageTokens: 100 } }),
    ).rejects.toThrow(/No observational memory record found/);
  });
});

// =============================================================================
// config-level hooks
// =============================================================================

describe('config-level hooks', () => {
  let storage: InMemoryMemory;
  const threadId = 'config-hooks-thread';

  beforeEach(() => {
    storage = createInMemoryStorage();
  });

  it('fires config-level hooks with call context on observe()', async () => {
    const hooks = {
      onObservationStart: vi.fn(),
      onObservationEnd: vi.fn(),
    };
    const om = createOM(storage, { hooks });
    const messages = createBulkMessages(10, threadId);

    await om.observe({ threadId, messages });

    expect(hooks.onObservationStart).toHaveBeenCalledOnce();
    expect(hooks.onObservationStart).toHaveBeenCalledWith(expect.objectContaining({ threadId, trigger: 'manual' }));
    expect(hooks.onObservationEnd).toHaveBeenCalledOnce();
    expect(hooks.onObservationEnd).toHaveBeenCalledWith(
      expect.objectContaining({
        threadId,
        trigger: 'manual',
        usage: expect.objectContaining({ inputTokens: expect.any(Number), outputTokens: expect.any(Number) }),
      }),
    );
  });

  it('threads the caller-provided trigger through to config-level hooks', async () => {
    const hooks = { onObservationEnd: vi.fn() };
    const om = createOM(storage, { hooks });
    const messages = createBulkMessages(10, threadId);

    await om.observe({ threadId, messages, trigger: 'turn-sync' });

    expect(hooks.onObservationEnd).toHaveBeenCalledWith(expect.objectContaining({ trigger: 'turn-sync' }));
  });

  it('fires config-level and per-call hooks together, keeping per-call payloads context-free', async () => {
    const configHooks = { onObservationEnd: vi.fn() };
    const callHooks = { onObservationEnd: vi.fn() };
    const om = createOM(storage, { hooks: configHooks });
    const messages = createBulkMessages(10, threadId);

    await om.observe({ threadId, messages, hooks: callHooks });

    expect(configHooks.onObservationEnd).toHaveBeenCalledOnce();
    expect(configHooks.onObservationEnd).toHaveBeenCalledWith(expect.objectContaining({ threadId, trigger: 'manual' }));
    // Per-call hooks keep their existing payload shape — no context fields.
    expect(callHooks.onObservationEnd).toHaveBeenCalledOnce();
    expect(callHooks.onObservationEnd.mock.calls[0]![0]).not.toHaveProperty('trigger');
    expect(callHooks.onObservationEnd.mock.calls[0]![0]).not.toHaveProperty('threadId');
    expect(callHooks.onObservationEnd).toHaveBeenCalledWith({
      usage: expect.objectContaining({ inputTokens: expect.any(Number), outputTokens: expect.any(Number) }),
    });
  });

  it('never fails the cycle when a config-level hook throws', async () => {
    const hooks = {
      onObservationStart: vi.fn(() => {
        throw new Error('consumer hook exploded');
      }),
      onObservationEnd: vi.fn(() => {
        throw new Error('consumer hook exploded');
      }),
    };
    const om = createOM(storage, { hooks });
    const messages = createBulkMessages(10, threadId);

    const result = await om.observe({ threadId, messages });

    expect(result.observed).toBe(true);
    expect(hooks.onObservationStart).toHaveBeenCalledOnce();
    expect(hooks.onObservationEnd).toHaveBeenCalledOnce();
  });

  it('fires config-level reflection hooks when reflection triggers', async () => {
    const hooks = {
      onReflectionStart: vi.fn(),
      onReflectionEnd: vi.fn(),
    };
    // Very low reflection threshold so observation triggers reflection.
    const om = createOM(storage, { observationTokens: 5, hooks });
    const messages = createBulkMessages(10, threadId);

    const result = await om.observe({ threadId, messages });

    expect(result.observed).toBe(true);
    expect(result.reflected).toBe(true);
    expect(hooks.onReflectionStart).toHaveBeenCalled();
    expect(hooks.onReflectionEnd).toHaveBeenCalledWith(
      expect.objectContaining({
        threadId,
        trigger: 'manual',
        usage: expect.objectContaining({ inputTokens: expect.any(Number), outputTokens: expect.any(Number) }),
      }),
    );
  });

  it('fires config-level reflection hooks from manual reflect()', async () => {
    const hooks = {
      onReflectionStart: vi.fn(),
      onReflectionEnd: vi.fn(),
    };
    const om = createOM(storage, { hooks });
    // Seed active observations so reflect() has something to compress.
    await om.observe({ threadId, messages: createBulkMessages(10, threadId) });
    hooks.onReflectionStart.mockClear();
    hooks.onReflectionEnd.mockClear();

    const result = await om.reflect(threadId);

    expect(result.reflected).toBe(true);
    expect(hooks.onReflectionStart).toHaveBeenCalledOnce();
    expect(hooks.onReflectionStart).toHaveBeenCalledWith(expect.objectContaining({ threadId, trigger: 'manual' }));
    expect(hooks.onReflectionEnd).toHaveBeenCalledOnce();
    expect(hooks.onReflectionEnd).toHaveBeenCalledWith(
      expect.objectContaining({
        threadId,
        trigger: 'manual',
        usage: expect.objectContaining({ inputTokens: expect.any(Number), outputTokens: expect.any(Number) }),
      }),
    );
  });

  it('never fails the cycle when a config-level hook returns a rejected promise', async () => {
    const hooks = {
      onObservationStart: vi.fn(async () => {
        throw new Error('async consumer hook exploded');
      }),
      onObservationEnd: vi.fn(async () => {
        throw new Error('async consumer hook exploded');
      }),
    };
    const om = createOM(storage, { hooks });

    const result = await om.observe({ threadId, messages: createBulkMessages(10, threadId) });

    expect(result.observed).toBe(true);
    expect(hooks.onObservationStart).toHaveBeenCalledOnce();
    expect(hooks.onObservationEnd).toHaveBeenCalledOnce();
    // Let the rejected hook promises settle; an unhandled rejection here would
    // fail the test run.
    await new Promise(resolve => setTimeout(resolve, 0));
  });

  it('fires config-level hooks for async-buffered cycles with usage and providerMetadata', async () => {
    const gatewayMetadata = { gateway: { cost: 0.0042, generationId: 'gen-buffer-abc' } };
    const hooks = {
      onObservationStart: vi.fn(),
      onObservationEnd: vi.fn(),
    };
    const om = createOM(storage, {
      messageTokens: 500,
      bufferTokens: 0.2,
      observerModel: createMockObserverModel(undefined, gatewayMetadata),
      hooks,
    });
    await storage.saveMessages({ messages: createBulkMessages(5, threadId) });

    // buffer() runs the cycle inline when awaited; the fire-and-forget lane is
    // covered by the triggerAsyncBuffering test below.
    const result = await om.buffer({ threadId });
    expect(result.buffered).toBe(true);

    expect(hooks.onObservationStart).toHaveBeenCalledWith(
      expect.objectContaining({ threadId, trigger: 'async-buffer' }),
    );
    expect(hooks.onObservationEnd).toHaveBeenCalledWith(
      expect.objectContaining({
        threadId,
        trigger: 'async-buffer',
        usage: expect.objectContaining({ inputTokens: expect.any(Number), outputTokens: expect.any(Number) }),
        providerMetadata: gatewayMetadata,
      }),
    );
  });

  it('keeps async-buffer hooks fire-and-forget when hookExecution is await', async () => {
    const observerModel = createMockObserverModel();
    const doStream = vi.spyOn(observerModel, 'doStream');
    const hooks = {
      onObservationStart: vi.fn(async () => {
        await Promise.resolve();
        throw new Error('ignored async-buffer hook failure');
      }),
      onObservationEnd: vi.fn(),
    };
    const om = createOM(storage, {
      messageTokens: 500,
      bufferTokens: 0.2,
      observerModel,
      hooks,
      hookExecution: 'await',
    });
    await storage.saveMessages({ messages: createBulkMessages(5, threadId) });

    await expect(om.buffer({ threadId })).resolves.toMatchObject({ buffered: true });

    expect(doStream).toHaveBeenCalledOnce();
    expect(hooks.onObservationEnd).toHaveBeenCalledOnce();
    await new Promise(resolve => setTimeout(resolve, 0));
  });

  it('reports failed async-buffered cycles through onObservationEnd.error instead of swallowing them', async () => {
    const failingModel = new MockLanguageModelV2({
      doGenerate: async () => {
        throw new Error('Observer failed');
      },
      doStream: async () => {
        throw new Error('Observer failed');
      },
    });
    const hooks = {
      onObservationStart: vi.fn(),
      onObservationEnd: vi.fn(),
    };
    const om = createOM(storage, { messageTokens: 500, bufferTokens: 0.2, observerModel: failingModel, hooks });
    await storage.saveMessages({ messages: createBulkMessages(5, threadId) });

    // The async-buffer strategy swallows failures (fire-and-forget contract),
    // so buffer() resolves — the failure must surface on the end hook.
    await om.buffer({ threadId });

    expect(hooks.onObservationStart).toHaveBeenCalledOnce();
    expect(hooks.onObservationEnd).toHaveBeenCalledOnce();
    expect(hooks.onObservationEnd).toHaveBeenCalledWith(
      expect.objectContaining({
        threadId,
        trigger: 'async-buffer',
        usage: undefined,
        error: expect.any(Error),
      }),
    );
    expect(hooks.onObservationEnd.mock.calls[0]![0].error.message).toMatch(/Observer failed/);
  });

  it('forwards the caller observability context through triggerAsyncBuffering to the observer', async () => {
    const observabilityContext = createObservabilityContext({});
    const observerCall = vi.spyOn(ObserverRunner.prototype, 'call');
    try {
      const om = createOM(storage, { messageTokens: 500, bufferTokens: 0.2 });
      const messages = createBulkMessages(5, threadId);
      await storage.saveMessages({ messages });
      const status = await om.getStatus({ threadId, messages });

      expect(
        await om.triggerAsyncBuffering({
          threadId,
          record: status.record,
          pendingTokens: status.pendingTokens,
          unbufferedPendingTokens: status.pendingTokens,
          unobservedMessages: messages,
          threshold: status.threshold,
          observabilityContext,
        }),
      ).toBe(true);
      await om.waitForBuffering(threadId, undefined, 5000);

      expect(observerCall).toHaveBeenCalledOnce();
      expect(observerCall.mock.calls[0]?.[3]?.observabilityContext).toBe(observabilityContext);
    } finally {
      observerCall.mockRestore();
    }
  });

  it('fires config-level hooks on the fire-and-forget triggerAsyncBuffering lane', async () => {
    const hooks = {
      onObservationStart: vi.fn(),
      onObservationEnd: vi.fn(),
    };
    const om = createOM(storage, { messageTokens: 500, bufferTokens: 0.2, hooks });
    const messages = createBulkMessages(5, threadId);
    await storage.saveMessages({ messages });

    const status = await om.getStatus({ threadId, messages });
    const triggered = await om.triggerAsyncBuffering({
      threadId,
      record: status.record,
      pendingTokens: status.pendingTokens,
      unbufferedPendingTokens: status.pendingTokens,
      unobservedMessages: messages,
      threshold: status.threshold,
    });
    expect(triggered).toBe(true);
    await om.waitForBuffering(threadId, undefined, 5000);

    expect(hooks.onObservationEnd).toHaveBeenCalledOnce();
    expect(hooks.onObservationEnd).toHaveBeenCalledWith(
      expect.objectContaining({
        threadId,
        trigger: 'async-buffer',
        usage: expect.objectContaining({ inputTokens: expect.any(Number), outputTokens: expect.any(Number) }),
      }),
    );
  });
});

describe('maxRetries validation', () => {
  it.each([Number.NaN, Number.POSITIVE_INFINITY, -1, 1.5])('rejects observation/reflection maxRetries of %s', value => {
    const storage = new InMemoryMemory({ db: new InMemoryDB() });
    for (const stage of ['observation', 'reflection'] as const) {
      expect(
        () =>
          new ObservationalMemory({
            storage,
            scope: 'thread',
            observation: {
              model: 'mock/model',
              messageTokens: 500,
              ...(stage === 'observation' ? { maxRetries: value } : {}),
            },
            reflection: {
              model: 'mock/model',
              observationTokens: 10000,
              ...(stage === 'reflection' ? { maxRetries: value } : {}),
            },
          }),
      ).toThrow(`${stage}.maxRetries must be a finite non-negative integer`);
    }
  });

  it('accepts zero retries', () => {
    const storage = new InMemoryMemory({ db: new InMemoryDB() });
    expect(
      () =>
        new ObservationalMemory({
          storage,
          scope: 'thread',
          observation: { model: 'mock/model', messageTokens: 500, maxRetries: 0 },
          reflection: { model: 'mock/model', observationTokens: 10000, maxRetries: 0 },
        }),
    ).not.toThrow();
  });
});
