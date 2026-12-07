/**
 * A durable run's original stream continues across suspension. When each request builds its own
 * Agent (as a multi-tenant server does), approving a tool call registers a second stream for the
 * same run while the first keeps carrying it. The next approval prompt on the first stream is a new
 * prompt, not a replay of the answered one, so thread subscribers must still see it.
 */
import { describe, expect, it } from 'vitest';
import { z } from 'zod/v4';
import { EventEmitterPubSub } from '../../events/event-emitter';
import { Mastra } from '../../mastra';
import { MockMemory } from '../../memory/mock';
import { InMemoryStore } from '../../storage';
import { createTool } from '../../tools';
import { Agent } from '../agent';
import { convertArrayToReadableStream, MockLanguageModelV2 } from './mock-model';

function twoApprovalsModel() {
  let calls = 0;
  const stream = (chunks: unknown[]) => ({
    rawCall: { rawPrompt: null, rawSettings: {} },
    warnings: [],
    stream: convertArrayToReadableStream([
      { type: 'stream-start', warnings: [] },
      { type: 'response-metadata', id: `id-${calls}`, modelId: 'mock', timestamp: new Date(0) },
      ...chunks,
    ]),
  });
  const finish = (finishReason: string) => ({
    type: 'finish',
    finishReason,
    usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
  });
  return new MockLanguageModelV2({
    doStream: async () => {
      calls++;
      if (calls <= 2) {
        return stream([
          { type: 'tool-call', toolCallId: `call-${calls}`, toolName: 'run', input: `{"cmd":"c${calls}"}` },
          finish('tool-calls'),
        ]) as any;
      }
      return stream([
        { type: 'text-start', id: 't' },
        { type: 'text-delta', id: 't', delta: 'done' },
        { type: 'text-end', id: 't' },
        finish('stop'),
      ]) as any;
    },
  });
}

describe('thread subscribers and a continued durable stream', () => {
  it.each([
    ['one agent for every request', false],
    ['a new agent per request', true],
  ])('see the second approval prompt with %s', async (_, perRequest) => {
    const storage = new InMemoryStore();
    const pubsub = new EventEmitterPubSub();
    const memory = new MockMemory({ storage });
    const model = twoApprovalsModel();
    const build = () => {
      const agent = new Agent({
        id: 'a',
        name: 'a',
        instructions: 'x',
        model,
        memory,
        durable: { executionEngine: 'default', storageVersion: 2 },
        tools: {
          run: createTool({
            id: 'run',
            description: 'run',
            inputSchema: z.object({ cmd: z.string() }),
            requireApproval: true,
            execute: async ({ cmd }) => cmd,
          }),
        },
      });
      agent.__setPubSub(pubsub);
      new Mastra({ storage, pubsub, agents: { a: agent }, logger: false });
      return agent;
    };
    const shared = build();
    const agentFor = () => (perRequest ? build() : shared);
    const ids = { resourceId: 'r', threadId: 't' };

    const subscription = await agentFor().subscribeToThread(ids);
    const seen: string[] = [];
    void (async () => {
      for await (const chunk of subscription.stream as AsyncIterable<any>) {
        seen.push(`${chunk.type}:${chunk.payload?.toolCallId ?? ''}`);
      }
    })();

    const first = await agentFor().stream('go', { memory: { resource: 'r', thread: 't' } });
    void (async () => {
      for await (const chunk of first.fullStream as AsyncIterable<any>) {
        if (chunk.type === 'tool-call-approval') break;
      }
    })();
    await expect.poll(() => seen).toContain('tool-call-approval:call-1');

    const resumed = await agentFor().approveToolCall({
      runId: first.runId,
      toolCallId: 'call-1',
      memory: { resource: 'r', thread: 't' },
    });
    void (async () => {
      for await (const chunk of resumed.fullStream as AsyncIterable<any>) {
        if (chunk.type === 'tool-call-approval') break;
      }
    })();

    await expect.poll(() => seen, { timeout: 5000 }).toContain('tool-call-approval:call-2');
    expect(seen.filter(entry => entry === 'tool-call-approval:call-1')).toHaveLength(1);
    subscription.unsubscribe();
  });
});
