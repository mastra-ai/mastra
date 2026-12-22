import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { convertArrayToReadableStream, MockLanguageModelV2 } from '@internal/ai-sdk-v5/test';
import { Agent, createSignal } from '@mastra/core/agent';
import { Mastra } from '@mastra/core/mastra';
import type { Processor } from '@mastra/core/processors';
import { createTool } from '@mastra/core/tools';
import { LibSQLStore } from '@mastra/libsql';
import { Memory } from '@mastra/memory';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { z } from 'zod';

/**
 * A delivery that times out is retried under the same signal id, so a run can receive one signal twice.
 * Observational Memory saves each step, and that save used to be handed both copies and stop the run with
 * "Generated message persistence requires every input message ID to be present exactly once."
 */

const RESOURCE = 'om-repeated-signal-resource';
const SIGNAL_ID = 'd0a7c1de-0000-5000-8000-000000000001';
const SAME = 'the build finished';
const TOOL_STEPS = 3;
const usage = { inputTokens: 10, outputTokens: 5, totalTokens: 15 };

const signal = (contents = SAME) =>
  createSignal({ id: SIGNAL_ID, type: 'notification', tagName: 'notification', contents });

describe('a signal delivered twice to a run with Observational Memory', () => {
  let dbDir: string;

  beforeEach(async () => {
    dbDir = await mkdtemp(join(tmpdir(), 'om-repeated-signal-'));
  });

  afterEach(async () => {
    await rm(dbDir, { recursive: true, force: true });
  });

  /** Runs three tool steps and an answer. `sendDuring[n]` lists the copies that arrive while tool call `n` runs. */
  async function run({
    wake = false,
    sendDuring,
    inputProcessors = [],
  }: {
    wake?: boolean;
    sendDuring: Record<number, string[]>;
    inputProcessors?: Processor[];
  }) {
    const threadId = randomUUID();
    const target = { resourceId: RESOURCE, threadId };
    const prompts: string[] = [];
    const model = new MockLanguageModelV2({
      doStream: async ({ prompt }) => {
        prompts.push(JSON.stringify(prompt));
        const step = prompts.length;
        const parts =
          step <= TOOL_STEPS
            ? [
                { type: 'tool-call' as const, toolCallId: `call-${step}`, toolName: 'work', input: `{"step":${step}}` },
                { type: 'finish' as const, finishReason: 'tool-calls' as const, usage },
              ]
            : [
                { type: 'text-start' as const, id: 't' },
                { type: 'text-delta' as const, id: 't', delta: 'all done' },
                { type: 'text-end' as const, id: 't' },
                { type: 'finish' as const, finishReason: 'stop' as const, usage },
              ];
        return { stream: convertArrayToReadableStream([{ type: 'stream-start' as const, warnings: [] }, ...parts]) };
      },
    });
    const storage = new LibSQLStore({ id: 'om-repeated-signal', url: `file:${join(dbDir, 'test.db')}` });
    await storage.init();
    const memory = new Memory({
      storage,
      options: {
        observationalMemory: {
          enabled: true,
          observation: { model, messageTokens: 500_000 },
          reflection: { model, observationTokens: 500_000 },
        },
      },
    });
    const work = createTool({
      id: 'work',
      description: 'Do one step of work',
      inputSchema: z.object({ step: z.number() }),
      execute: async ({ step }) => {
        for (const contents of sendDuring[step] ?? []) {
          await agent.sendSignal(signal(contents), target).accepted;
        }
        return { finished: step };
      },
    });
    const agent: Agent = new Agent({
      id: 'worker',
      name: 'worker',
      instructions: 'Work.',
      model,
      tools: { work },
      memory,
      inputProcessors,
    });
    new Mastra({ agents: { worker: agent }, storage, logger: false });

    let output;
    if (wake) {
      const accepted = await agent.sendSignal(signal(), {
        ...target,
        ifIdle: { behavior: 'wake', streamOptions: { maxSteps: 10 } },
      }).accepted;
      if (accepted.action !== 'wake') throw new Error(`expected a wake, got ${accepted.action}`);
      output = accepted.output!;
    } else {
      output = await agent.stream('start', { memory: { thread: threadId, resource: RESOURCE }, maxSteps: 10 });
    }
    await output.consumeStream();

    const { messages } = await memory.recall({ threadId, resourceId: RESOURCE, perPage: false });
    const toolResults = messages.flatMap(message =>
      message.content.parts.flatMap(part =>
        part.type === 'tool-invocation' && part.toolInvocation.state === 'result'
          ? [part.toolInvocation.toolCallId]
          : [],
      ),
    );
    return {
      stoppedBy: output.tripwire?.reason,
      modelCalls: prompts.length,
      lastPrompt: prompts.at(-1)!,
      signals: messages
        .filter(message => message.id === SIGNAL_ID)
        .map(message => message.content.parts.map(part => (part.type === 'text' ? part.text : part.type)).join()),
      messageIds: messages.map(message => message.id),
      toolResults,
      firstResult: messages
        .flatMap(message => message.content.parts)
        .flatMap(part =>
          part.type === 'tool-invocation' && part.toolInvocation.toolCallId === 'call-1' ? [part.toolInvocation] : [],
        ),
      answer: JSON.stringify(messages.at(-1)?.content.parts).includes('all done'),
    };
  }

  it.each([
    { name: 'control: one copy', sendDuring: { 1: [SAME] } },
    { name: 'two copies during one step', sendDuring: { 1: [SAME, SAME] } },
    { name: 'three copies during one step', sendDuring: { 2: [SAME, SAME, SAME] } },
    { name: 'the copy that woke the run, then another', wake: true, sendDuring: { 1: [SAME] } },
    { name: 'a saved copy, then two more', wake: true, sendDuring: { 2: [SAME, SAME] } },
  ])('finishes and stores everything once: $name', async ({ wake, sendDuring }) => {
    const result = await run({ wake, sendDuring });

    expect(result.stoppedBy).toBeUndefined();
    expect(result.modelCalls).toBe(TOOL_STEPS + 1);
    expect(result.lastPrompt.match(/the build finished/g)).toHaveLength(1);
    expect(result.signals).toEqual([SAME]);
    expect(new Set(result.messageIds).size).toBe(result.messageIds.length);
    expect(result.toolResults).toEqual(['call-1', 'call-2', 'call-3']);
    expect(result.answer).toBe(true);
  });

  it.each([
    { name: 'before the first was read', sendDuring: { 1: [SAME, 'the build failed'] } },
    { name: 'after the first was read and saved', sendDuring: { 1: [SAME], 2: ['the build failed'] } },
  ])('shows and stores the newer content when a copy changed $name', async ({ sendDuring }) => {
    const result = await run({ sendDuring });

    expect(result.stoppedBy).toBeUndefined();
    expect(result.modelCalls).toBe(TOOL_STEPS + 1);
    expect(result.lastPrompt.match(/the build failed/g)).toHaveLength(1);
    expect(result.signals).toEqual(['the build failed']);
    expect(new Set(result.messageIds).size).toBe(result.messageIds.length);
    expect(result.toolResults).toEqual(['call-1', 'call-2', 'call-3']);
  });

  it('shows and stores the later result when a processor adds an edited copy of a saved tool message', async () => {
    const redact: Processor = {
      id: 'redact',
      processInputStep: ({ messageList, stepNumber }) => {
        if (stepNumber !== 2) return messageList;
        const copy = structuredClone(
          messageList.get.all.db().find(message => JSON.stringify(message.content.parts).includes('call-1')),
        )!;
        for (const part of copy.content.parts) {
          if (part.type === 'tool-invocation' && part.toolInvocation.toolCallId === 'call-1') {
            part.toolInvocation = { ...part.toolInvocation, state: 'result', result: { finished: 'redacted' } };
          }
        }
        return messageList.add(copy, 'response', { merge: false });
      },
    };
    const result = await run({ sendDuring: {}, inputProcessors: [redact] });

    expect(result.stoppedBy).toBeUndefined();
    expect(result.modelCalls).toBe(TOOL_STEPS + 1);
    expect(result.lastPrompt.match(/redacted/g)).toHaveLength(1);
    expect(result.firstResult).toMatchObject([{ state: 'result', result: { finished: 'redacted' } }]);
    expect(result.toolResults).toEqual(['call-1', 'call-2', 'call-3']);
  });
});
