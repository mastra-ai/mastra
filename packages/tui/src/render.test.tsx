import { MockLanguageModelV2 } from '@internal/ai-sdk-v5/test';
import { Agent } from '@mastra/core/agent';
import { Mastra } from '@mastra/core/mastra';
import { MockMemory } from '@mastra/core/memory';
import { InMemoryStore } from '@mastra/core/storage';
import { createTool } from '@mastra/core/tools';
import { createTestRenderer } from '@opentui/core/testing';
import type { TestRendererSetup } from '@opentui/core/testing';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';

import { renderTUI } from './render';
import type { RenderedTUI } from './render';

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

const rendered: { ui: RenderedTUI; t: TestRendererSetup }[] = [];
afterEach(async () => {
  for (const { ui, t } of rendered.splice(0)) {
    ui.stop();
    await t.dispose();
  }
});

async function open(agent: Agent<any, any, any, any>) {
  const t = await createTestRenderer({ width: 100, height: 30, exitOnCtrlC: false });
  const ui = await renderTUI({ agent, resourceId: 'user-1', threadId: 'thread-1', renderer: t.renderer });
  rendered.push({ ui, t });
  const screen = async (text: string) => {
    let frame = '';
    await vi.waitFor(
      async () => {
        await t.renderOnce();
        frame = t.captureCharFrame();
        expect(frame).toContain(text);
      },
      { timeout: 3000 },
    );
    return frame;
  };
  return { ui, t, screen };
}

describe('renderTUI', () => {
  it('sends what the user types and shows the reply', async () => {
    const { agent } = agentWith(model([reply('Hello from the agent')]));
    const { t, screen } = await open(agent);

    await t.mockInput.typeText('hi');
    t.mockInput.pressEnter();

    const frame = await screen('Hello from the agent');
    expect(frame).toContain('› hi');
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

    await t.mockInput.typeText('find docs');
    t.mockInput.pressEnter();
    await screen('Allow lookup');
    expect(lookup).not.toHaveBeenCalled();

    t.mockInput.pressKey('y');

    await screen('Found the docs');
    expect(lookup).toHaveBeenCalledOnce();
  });

  it('exits on ctrl+c', async () => {
    const { agent } = agentWith(model([reply('x')]));
    const { ui, t } = await open(agent);

    t.mockInput.pressCtrlC();

    await expect(ui.closed).resolves.toBeUndefined();
  });
});
