import { MockLanguageModelV2 } from '@internal/ai-sdk-v5/test';
import { Agent } from '@mastra/core/agent';
import { Mastra } from '@mastra/core/mastra';
import { MockMemory } from '@mastra/core/memory';
import { InMemoryStore } from '@mastra/core/storage';
import { createTool } from '@mastra/core/tools';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';

import { renderTUI } from './render';
import type { RenderedTUI } from './render';
import { screen as waitFor, TestTerminal } from './test-terminal';

const usage = { inputTokens: 1, outputTokens: 1, totalTokens: 2 };

function model(scripts: any[][]) {
  let call = 0;
  return new MockLanguageModelV2({
    doStream: async () => {
      const parts = scripts[Math.min(call++, scripts.length - 1)]!;
      const stream = new ReadableStream({
        start(controller) {
          controller.enqueue({ type: 'stream-start', warnings: [] });
          for (const part of parts) controller.enqueue(part);
          controller.close();
        },
      });
      return { rawCall: { rawPrompt: null, rawSettings: {} }, warnings: [], stream };
    },
  });
}

const reply = (text: string) => [
  { type: 'text-start', id: 't' },
  { type: 'text-delta', id: 't', delta: text },
  { type: 'text-end', id: 't' },
  { type: 'finish', finishReason: 'stop', usage },
];

function agentWith(m: MockLanguageModelV2) {
  const lookup = vi.fn(async ({ q }: { q: string }) => ({ found: q }));
  const agent = new Agent({
    id: 'helper',
    name: 'helper',
    instructions: 'test',
    model: m,
    memory: new MockMemory({ storage: new InMemoryStore() }),
    tools: {
      lookup: createTool({
        id: 'lookup',
        description: 'look up',
        inputSchema: z.object({ q: z.string() }),
        requireApproval: true,
        execute: lookup,
      }),
    },
  });
  const mastra = new Mastra({ agents: { agent }, storage: new InMemoryStore(), logger: false });
  return { agent: mastra.getAgent('agent'), lookup };
}

const rendered: RenderedTUI[] = [];
afterEach(() => {
  for (const ui of rendered.splice(0)) ui.stop();
});

async function open(agent: Agent<any, any, any, any>) {
  const t = new TestTerminal();
  const ui = await renderTUI({ agent, resourceId: 'user-1', threadId: 'thread-1', terminal: t });
  rendered.push(ui);
  return { ui, t, screen: (text: string) => waitFor(ui.tui, text) };
}

describe('renderTUI', () => {
  it('sends what the user types and shows the reply', async () => {
    const { agent } = agentWith(model([reply('Hello from the agent')]));
    const { t, screen } = await open(agent);

    t.type('hi');
    t.enter();

    const frame = await screen('Hello from the agent');
    expect(frame).toMatch(/▄+\n.*hi.*\n.*▀+/);
  });

  it("shows the agent's model in the status line", async () => {
    const { agent } = agentWith(model([reply('x')]));
    const { screen } = await open(agent);

    expect(await screen('mock-provider/mock-model-id')).toMatch(/helper · mock-provider\/mock-model-id · thread-1/);
  });

  it('asks before running a tool that needs approval and runs it on y', async () => {
    const { agent, lookup } = agentWith(
      model([
        [
          { type: 'tool-call', toolCallId: 'c1', toolName: 'lookup', input: '{"q":"docs"}' },
          { type: 'finish', finishReason: 'tool-calls', usage },
        ],
        reply('Found the docs'),
      ]),
    );
    const { t, screen } = await open(agent);

    t.type('find docs');
    t.enter();
    await screen('Allow lookup');
    expect(lookup).not.toHaveBeenCalled();

    t.input('y');

    await screen('Found the docs');
    expect(lookup).toHaveBeenCalledOnce();
  });

  it('exits on ctrl+c', async () => {
    const { agent } = agentWith(model([reply('x')]));
    const { ui, t } = await open(agent);

    t.ctrlC();

    await expect(ui.closed).resolves.toBeUndefined();
  });
});
