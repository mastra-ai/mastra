/**
 * COR-1695: a repeat approve or decline on a durable run that already finished must say the
 * run is gone, not that it belongs to a different resource. A finished run's workflow row is
 * deleted, so the server cannot tell it apart from a run that never existed.
 *
 * Real path: `@mastra/client-js` -> Hono `MastraServer` (via `app.fetch`) -> durable Agent,
 * with model responses served by aimock.
 */
import { createOpenAI } from '@ai-sdk/openai';
import { LLMock } from '@copilotkit/aimock';
import { MastraClient } from '@mastra/client-js';
import { Agent } from '@mastra/core/agent';
import { createDurableAgent, createEventedAgent } from '@mastra/core/agent/durable';
import { Mastra } from '@mastra/core/mastra';
import { InMemoryStore } from '@mastra/core/storage';
import { createTool } from '@mastra/core/tools';
import { Hono } from 'hono';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { MastraServer } from '../index';

type Chunk = { type: string; payload?: { toolCallId?: string }; runId?: string };

describe.each(['durable', 'evented'] as const)('repeat approval on a finished %s run (COR-1695)', kind => {
  let llm: LLMock;

  beforeAll(async () => {
    llm = new LLMock({ port: 0 });
    await llm.start();
    llm.on(
      { endpoint: 'chat', hasToolResult: false },
      { toolCalls: [{ id: 'call_server', name: 'serverTool', arguments: { value: 'a' } }] },
    );
    llm.on({ endpoint: 'chat', hasToolResult: true }, { content: 'All done.' });
  });

  afterAll(async () => {
    await llm.stop();
  });

  async function setup() {
    const openai = createOpenAI({ apiKey: 'aimock-test-key', baseURL: `${llm.url.replace(/\/+$/, '')}/v1` });
    const agent = new Agent({
      id: 'approval-agent',
      name: 'approval-agent',
      instructions: 'Use the tools.',
      model: openai('gpt-4o-mini'),
      tools: {
        serverTool: createTool({
          id: 'serverTool',
          description: 'Server tool that needs approval.',
          inputSchema: z.object({ value: z.string() }),
          requireApproval: true,
          execute: async ({ value }) => ({ ok: value }),
        }),
      },
    });
    const mastra = new Mastra({
      logger: false,
      storage: new InMemoryStore(),
      agents: { agent: kind === 'durable' ? createDurableAgent({ agent }) : createEventedAgent({ agent }) },
    });
    const app = new Hono();
    await new MastraServer({ app, mastra, prefix: '/api' }).init();
    const fetchViaApp: typeof fetch = async (input, init) => app.fetch(new Request(input, init));
    return new MastraClient({ baseUrl: 'http://localhost', retries: 0, fetch: fetchViaApp }).getAgent('agent');
  }

  async function collect(response: {
    processDataStream: (opts: { onChunk: (c: Chunk) => Promise<void> }) => Promise<void>;
  }) {
    const chunks: Chunk[] = [];
    await response.processDataStream({
      onChunk: async chunk => {
        chunks.push(chunk);
      },
    });
    return chunks;
  }

  it('answers a repeat approve or decline with not found', async () => {
    const agent = await setup();
    const response = await agent.stream('Do the thing.');
    let onApproval: (chunk: Chunk) => void = () => {};
    const approvalSeen = new Promise<Chunk>(resolve => {
      onApproval = resolve;
    });
    const initialStreamDone = response
      .processDataStream({
        onChunk: async chunk => {
          if (chunk.type === 'tool-call-approval') onApproval(chunk);
        },
      })
      .finally(() => onApproval({ type: 'closed-without-approval' }));
    const runId = (await approvalSeen).runId;
    if (!runId) throw new Error('stream did not suspend for approval');

    const approved = await collect(await agent.approveToolCall({ runId, toolCallId: 'call_server' }));
    expect(approved.some(c => c.type === 'finish')).toBe(true);
    await initialStreamDone;

    for (const repeat of [agent.approveToolCall, agent.declineToolCall]) {
      await expect(repeat.call(agent, { runId, toolCallId: 'call_server' })).rejects.toMatchObject({
        status: 404,
        message: expect.stringContaining('Durable run not found or no longer suspended'),
      });
    }
  }, 40_000);
});
