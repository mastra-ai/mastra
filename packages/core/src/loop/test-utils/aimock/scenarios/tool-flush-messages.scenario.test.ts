import { stepCountIs } from '@internal/ai-sdk-v5';
import { expect, it, vi } from 'vitest';
import { z } from 'zod/v4';
import type { MastraDBMessage } from '../../../../agent/message-list';
import { assertNoDuplicateParts } from '../../../../agent/test-utils';
import { MockMemory } from '../../../../memory/mock';
import { createTool } from '../../../../tools';
import {
  describeForAllEngines,
  isDurableEngineVariant,
  runLoopScenario,
  useLoopScenarioAimock,
} from '../aimock-scenario';

/**
 * A tool that reads the persisted thread mid-invocation (fork, export) calls
 * `context.agent.flushMessages()` first, so the store holds the call it runs
 * in. Every engine must supply that callback when memory is writable (#33165),
 * and none when memory is read-only.
 */

function invocationIds(messages: MastraDBMessage[]) {
  return messages
    .filter(message => message.role === 'assistant')
    .flatMap(message => message.content.parts)
    .filter(part => part.type === 'tool-invocation')
    .map(part => (part as Extract<typeof part, { type: 'tool-invocation' }>).toolInvocation.toolCallId);
}

describeForAllEngines('AIMock loop scenario: tools flush the current invocation before reading the thread', engine => {
  const getMock = useLoopScenarioAimock();

  it('persists the running call when a tool flushes before reading memory', async () => {
    const memory = new MockMemory();
    const threadId = `tool-flush-${engine}`;
    const resourceId = 'resource-tool-flush';
    let hadFlush: boolean | undefined;
    let exportedIds: string[] | undefined;
    const exportThread = createTool({
      id: 'exportThread',
      description: 'Exports the current thread.',
      inputSchema: z.object({}),
      outputSchema: z.object({ count: z.number() }),
      execute: async (_input, context) => {
        hadFlush = typeof context?.agent?.flushMessages === 'function';
        await context?.agent?.flushMessages?.();
        const { messages } = await memory.recall({ threadId, resourceId });
        exportedIds = invocationIds(messages);
        return { count: messages.length };
      },
    });

    const { output } = await runLoopScenario({
      engine,
      llm: getMock(),
      prompt: 'Export this thread.',
      tools: { exportThread },
      memory,
      threadId,
      resourceId,
      savePerStep: false,
      stopWhen: stepCountIs(3),
      fixtures: llm => {
        llm.on(
          { endpoint: 'chat', sequenceIndex: 0 },
          { toolCalls: [{ id: 'call_export', name: 'exportThread', arguments: {} }] },
        );
        llm.on({ endpoint: 'chat', sequenceIndex: 1 }, { content: 'Exported.' });
      },
    });

    expect(await output.text).toBe('Exported.');
    expect(hadFlush).toBe(true);
    expect(exportedIds).toContain('call_export');

    const { messages } = await memory.recall({ threadId, resourceId });
    for (const message of messages) assertNoDuplicateParts(message.content.parts);
    expect(invocationIds(messages)).toEqual(['call_export']);
  });

  it('keeps data parts the tool wrote before flushing', async () => {
    const memory = new MockMemory();
    const threadId = `tool-flush-data-${engine}`;
    const resourceId = 'resource-tool-flush-data';
    const exportThread = createTool({
      id: 'exportThread',
      description: 'Exports the current thread.',
      inputSchema: z.object({}),
      outputSchema: z.object({ ok: z.boolean() }),
      execute: async (_input, context) => {
        await context?.writer?.custom({ type: 'data-export-progress', data: { step: 'before-flush' } });
        await context?.agent?.flushMessages?.();
        await context?.agent?.flushMessages?.();
        return { ok: true };
      },
    });

    const { output } = await runLoopScenario({
      engine,
      llm: getMock(),
      prompt: 'Export this thread.',
      tools: { exportThread },
      memory,
      threadId,
      resourceId,
      savePerStep: false,
      stopWhen: stepCountIs(3),
      fixtures: llm => {
        llm.on(
          { endpoint: 'chat', sequenceIndex: 0 },
          { toolCalls: [{ id: 'call_export', name: 'exportThread', arguments: {} }] },
        );
        llm.on({ endpoint: 'chat', sequenceIndex: 1 }, { content: 'Exported.' });
      },
    });

    expect(await output.text).toBe('Exported.');
    const { messages } = await memory.recall({ threadId, resourceId });
    for (const message of messages) assertNoDuplicateParts(message.content.parts);
    const dataParts = messages
      .flatMap(message => message.content.parts)
      .filter(part => part.type === 'data-export-progress');
    expect(dataParts).toHaveLength(1);
  });

  it('supplies no flush when memory is read-only', async () => {
    const memory = new MockMemory();
    const threadId = `tool-flush-read-only-${engine}`;
    const resourceId = 'resource-tool-flush-read-only';
    let hadFlush: boolean | undefined;
    const exportThread = createTool({
      id: 'exportThread',
      description: 'Exports the current thread.',
      inputSchema: z.object({}),
      outputSchema: z.object({ ok: z.boolean() }),
      execute: async (_input, context) => {
        hadFlush = typeof context?.agent?.flushMessages === 'function';
        return { ok: true };
      },
    });

    const { output } = await runLoopScenario({
      engine,
      llm: getMock(),
      prompt: 'Export this thread.',
      tools: { exportThread },
      memory,
      threadId,
      resourceId,
      memoryOptions: { readOnly: true },
      stopWhen: stepCountIs(3),
      fixtures: llm => {
        llm.on(
          { endpoint: 'chat', sequenceIndex: 0 },
          { toolCalls: [{ id: 'call_export', name: 'exportThread', arguments: {} }] },
        );
        llm.on({ endpoint: 'chat', sequenceIndex: 1 }, { content: 'Exported.' });
      },
    });

    expect(await output.text).toBe('Exported.');
    expect(hadFlush).toBe(false);
    const { messages } = await memory.recall({ threadId, resourceId });
    expect(messages).toEqual([]);
  });

  // The durable flush shares its save with suspension, which logs a failed save and goes on.
  // A tool that asked for the save must learn it did not land.
  it.runIf(isDurableEngineVariant(engine))('rejects the flush when the save fails', async () => {
    const memory = new MockMemory();
    const threadId = `tool-flush-failure-${engine}`;
    const resourceId = 'resource-tool-flush-failure';
    let flushError: unknown;
    const exportThread = createTool({
      id: 'exportThread',
      description: 'Exports the current thread.',
      inputSchema: z.object({}),
      outputSchema: z.object({ ok: z.boolean() }),
      execute: async (_input, context) => {
        const save = vi.spyOn(memory, 'saveMessages').mockRejectedValueOnce(new Error('storage unavailable'));
        try {
          await context?.agent?.flushMessages?.();
        } catch (error) {
          flushError = error;
        } finally {
          save.mockRestore();
        }
        return { ok: flushError === undefined };
      },
    });

    const { output } = await runLoopScenario({
      engine,
      llm: getMock(),
      prompt: 'Export this thread.',
      tools: { exportThread },
      memory,
      threadId,
      resourceId,
      savePerStep: false,
      stopWhen: stepCountIs(3),
      fixtures: llm => {
        llm.on(
          { endpoint: 'chat', sequenceIndex: 0 },
          { toolCalls: [{ id: 'call_export', name: 'exportThread', arguments: {} }] },
        );
        llm.on({ endpoint: 'chat', sequenceIndex: 1 }, { content: 'Export failed.' });
      },
    });

    expect(await output.text).toBe('Export failed.');
    expect(String((flushError as Error | undefined)?.message)).toMatch(/storage unavailable/);
    const { messages } = await memory.recall({ threadId, resourceId });
    expect(invocationIds(messages)).toEqual(['call_export']);
  });
});
