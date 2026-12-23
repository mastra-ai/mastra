import type { LanguageModelV2, LanguageModelV2Prompt } from '@ai-sdk/provider-v5';
import { MockLanguageModelV2, convertArrayToReadableStream } from '@internal/ai-sdk-v5/test';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { Agent } from '../agent';
import { DurableStepIds } from '../agent/durable/constants';
import { globalRunRegistry } from '../agent/durable/run-registry';
import { InMemoryServerCache } from '../cache';
import { EventEmitterPubSub } from '../events/event-emitter';
import { Mastra } from '../mastra';
import { MockMemory } from '../memory/mock';
import { InMemoryStore } from '../storage';
import { createTool } from '../tools';
import type { OutputProcessor } from './index';

type Engine = 'plain' | 'default' | 'evented';

/** Answers, asks for an approved tool, then answers again once the tool's result is in the prompt. */
const model = new MockLanguageModelV2({
  doStream: async ({ prompt }: { prompt: LanguageModelV2Prompt }) => {
    const answered = prompt.at(-1)?.role === 'tool';
    return {
      stream: convertArrayToReadableStream([
        { type: 'stream-start', warnings: [] },
        { type: 'text-start', id: 't' },
        { type: 'text-delta', id: 't', delta: answered ? 'Done.' : 'Saving.' },
        { type: 'text-end', id: 't' },
        ...(answered ? [] : [{ type: 'tool-call', toolCallId: 'call-save', toolName: 'save', input: '{}' }]),
        {
          type: 'finish',
          finishReason: answered ? 'stop' : 'tool-calls',
          usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
        },
      ] as any[]),
      rawCall: { rawPrompt: null, rawSettings: {} },
      warnings: [],
    };
  },
}) as unknown as LanguageModelV2;

const save = createTool({
  id: 'save',
  description: 'Save',
  inputSchema: z.object({}),
  requireApproval: true,
  execute: async () => ({ saved: true }),
});

describe('processor durableState', () => {
  const cleanup: (() => Promise<void>)[] = [];

  afterEach(async () => {
    for (const fn of cleanup.splice(0).reverse()) await fn();
    globalRunRegistry.clear();
  });

  /**
   * Each call starts a process and stops the one before it. Processes share only storage and the
   * server cache, as after a restart.
   */
  function processes(engine: Engine, outputProcessors: (process: string) => OutputProcessor[]) {
    const storage = new InMemoryStore();
    const cache = new InMemoryServerCache();
    let stopPrevious = async () => {};
    const start = (process: string) => {
      const stopped = stopPrevious();
      const pubsub = new EventEmitterPubSub();
      const agent = new Agent({
        id: 'saver',
        name: 'saver',
        instructions: 'test',
        model,
        tools: { save },
        memory: new MockMemory({ storage }),
        outputProcessors: outputProcessors(process),
        ...(engine === 'plain' ? {} : { durable: { executionEngine: engine } }),
      });
      const mastra = new Mastra({ agents: { saver: agent }, storage, pubsub, cache, logger: false });
      stopPrevious = async () => {
        await mastra.shutdown();
        await pubsub.close();
        globalRunRegistry.clear();
      };
      cleanup.push(() => stopPrevious());
      return { agent: mastra.getAgent('saver'), stopped };
    };
    return { start, storage };
  }

  const answerCounter = (process: string, log: string[]): OutputProcessor => ({
    id: 'answer-counter',
    processOutputStream: async ({ part, durableState }) => {
      if (part.type === 'text-delta') durableState.answers = ((durableState.answers as number) ?? 0) + 1;
      return part;
    },
    processOutputStep: async ({ durableState, messages }) => {
      log.push(`end:${durableState.answers}@${process}`);
      return messages;
    },
  });

  const memory = { thread: 'thread-1', resource: 'user-1' };

  /** Runs to the approval request; a durable run's stream stays open while it waits, so stop reading there. */
  async function toApproval(engine: Engine, { start, storage }: ReturnType<typeof processes>) {
    const { agent } = start('P1');
    const stream = await agent.stream('Save it.', { memory });
    let approval: any;
    for await (const chunk of stream.fullStream) {
      if (chunk.type === 'tool-call-approval') {
        approval = chunk;
        break;
      }
    }
    expect(approval?.payload.toolName).toBe('save');
    if (engine !== 'plain') {
      const workflows = (await storage.getStore('workflows'))!;
      await vi.waitFor(async () => {
        const run = await workflows.getWorkflowRunById({
          runId: stream.runId,
          workflowName: DurableStepIds.AGENTIC_LOOP,
        });
        const snapshot = typeof run?.snapshot === 'string' ? JSON.parse(run.snapshot) : run?.snapshot;
        expect(snapshot?.status).toBe('suspended');
      });
    }
    return { runId: stream.runId, toolCallId: approval.payload.toolCallId as string };
  }

  it.each(['plain', 'default', 'evented'] as const)(
    'restores durableState when a %s run is approved in another process',
    async engine => {
      const log: string[] = [];
      const run = processes(engine, process => [answerCounter(process, log)]);

      const approval = await toApproval(engine, run);
      const { agent, stopped } = run.start('P2');
      await stopped;
      const resumed = await agent.approveToolCall({ ...approval, memory });
      for await (const _ of resumed.fullStream);

      expect(await resumed.text).toContain('Done.');
      expect(log).toEqual(['end:1@P1', 'end:2@P2']);
    },
  );

  it.each(['plain', 'default', 'evented'] as const)(
    'fails a %s run when a processor puts a value storage cannot keep in durableState',
    async engine => {
      const dated: OutputProcessor = {
        id: 'dated',
        processOutputStream: async ({ part, durableState }) => {
          durableState.at = new Date(0);
          return part;
        },
      };
      const { agent } = processes(engine, () => [dated]).start('P1');

      const stream = await agent.stream('Save it.', { memory });
      const chunks: any[] = [];
      for await (const chunk of stream.fullStream) chunks.push(chunk);

      const error = chunks.find(chunk => chunk.type === 'error');
      expect(JSON.stringify(error?.payload)).toContain('PROCESSOR_DURABLE_STATE_NOT_JSON');
      expect(chunks.some(chunk => chunk.type === 'tool-call-approval')).toBe(false);
    },
  );
});
