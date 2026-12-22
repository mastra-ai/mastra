import { MockLanguageModelV2, simulateReadableStream } from '@internal/ai-sdk-v5/test';
import { describe, expect, it } from 'vitest';
import { z } from 'zod/v4';
import { createTool } from '../../tools';
import { Agent } from '../agent';

function makeModel() {
  let call = 0;
  return new MockLanguageModelV2({
    doStream: async () => {
      call++;
      const chunks =
        call % 2 === 1
          ? [
              { type: 'stream-start' as const, warnings: [] },
              {
                type: 'tool-call' as const,
                toolCallId: `tc${call}`,
                toolName: 'editFile',
                input: JSON.stringify({ path: 'config/x.json' }),
              },
              {
                type: 'finish' as const,
                finishReason: 'tool-calls' as const,
                usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
              },
            ]
          : [
              { type: 'stream-start' as const, warnings: [] },
              { type: 'text-start' as const, id: 't' },
              { type: 'text-delta' as const, id: 't', delta: 'ok' },
              { type: 'text-end' as const, id: 't' },
              {
                type: 'finish' as const,
                finishReason: 'stop' as const,
                usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
              },
            ];
      return { stream: simulateReadableStream({ chunks }) };
    },
  });
}

describe('tool approval on an agent not registered on a Mastra (#32992)', () => {
  for (const decide of ['approveToolCall', 'declineToolCall'] as const) {
    it(`${decide} resumes the suspended run`, async () => {
      const toolSawMastra: unknown[] = [];
      const editFile = createTool({
        id: 'editFile',
        description: 'edit',
        inputSchema: z.object({ path: z.string() }),
        requireApproval: true,
        execute: async (_input, context) => {
          toolSawMastra.push(context?.mastra);
          return { ok: true };
        },
      });
      const agent = new Agent({ id: 'a', name: 'a', instructions: 'x', model: makeModel(), tools: { editFile } });

      const stream = await agent.stream('edit config');
      let pending: { runId: string; toolCallId: string } | undefined;
      for await (const chunk of stream.fullStream) {
        if (chunk.type === 'tool-call-approval')
          pending = { runId: stream.runId, toolCallId: chunk.payload.toolCallId };
      }
      expect(pending).toBeDefined();

      const resumed = await agent[decide](pending!);
      let text = '';
      for await (const chunk of resumed.fullStream) {
        if (chunk.type === 'text-delta') text += chunk.payload.text;
      }
      expect(text).toBe('ok');
      // The in-memory Mastra only holds snapshots; tools still run without a Mastra.
      expect(toolSawMastra).toEqual(decide === 'approveToolCall' ? [undefined] : []);
    });
  }
});

describe('approving a tool an input processor added, on an unregistered agent', () => {
  it('runs the processor-added tool after approval', async () => {
    let ran = 0;
    const editFile = createTool({
      id: 'editFile',
      description: 'edit',
      inputSchema: z.object({ path: z.string() }),
      requireApproval: true,
      execute: async () => {
        ran++;
        return { ok: true };
      },
    });
    const agent = new Agent({
      id: 'a',
      name: 'a',
      instructions: 'x',
      model: makeModel(),
      inputProcessors: [{ id: 'add-tool', processInputStep: async ({ tools }) => ({ tools: { ...tools, editFile } }) }],
    });

    const stream = await agent.stream('edit config');
    let toolCallId: string | undefined;
    for await (const chunk of stream.fullStream) {
      if (chunk.type === 'tool-call-approval') toolCallId = chunk.payload.toolCallId;
    }
    expect(toolCallId).toBeDefined();

    const resumed = await agent.approveToolCall({ runId: stream.runId, toolCallId: toolCallId! });
    for await (const _ of resumed.fullStream) {
      // drain
    }
    expect(ran).toBe(1);
  });
});

describe('standalone agent fallback Mastra host', () => {
  it('gives concurrent first callers the same host while the Mastra module is still loading', async () => {
    const { mastraCtorHolder } = await import('../../mastra/mastra-ctor-holder');
    const { PlainAgentExecutionEngine } = await import('../plain-execution-engine');
    const saved = mastraCtorHolder.ctor;
    mastraCtorHolder.ctor = undefined;
    try {
      const engine = new PlainAgentExecutionEngine('agent');
      const [a, b] = await Promise.all([engine.getOrCreateEphemeralMastra(), engine.getOrCreateEphemeralMastra()]);
      expect(a).toBe(b);
      expect(await engine.getOrCreateEphemeralMastra()).toBe(a);
    } finally {
      mastraCtorHolder.ctor = saved;
    }
  });
});
