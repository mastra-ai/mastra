import { convertArrayToReadableStream, MockLanguageModelV2 } from '@internal/ai-sdk-v5/test';
import { Agent } from '@mastra/core/agent';
import { Mastra } from '@mastra/core/mastra';
import { createTool } from '@mastra/core/tools';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';

import { handleChatStream } from '../chat-route';
import { transformAgent } from '../transformers';
import type { AgentDataPart, AgentStepDataPart } from '../transformers';

/** Calls `toolName` on the first turn and answers with text on the next. */
function callsToolThenAnswers(toolName: string, input: object) {
  let turn = 0;
  const usage = { inputTokens: 1, outputTokens: 1, totalTokens: 2 };
  return new MockLanguageModelV2({
    doStream: async () => ({
      stream: convertArrayToReadableStream(
        (turn++ === 0
          ? [
              { type: 'stream-start', warnings: [] },
              { type: 'tool-call', toolCallId: `call-${toolName}`, toolName, input: JSON.stringify(input) },
              { type: 'finish', finishReason: 'tool-calls', usage },
            ]
          : [
              { type: 'stream-start', warnings: [] },
              { type: 'text-start', id: 't' },
              { type: 'text-delta', id: 't', delta: 'done' },
              { type: 'text-end', id: 't' },
              { type: 'finish', finishReason: 'stop', usage },
            ]) as any,
      ),
      rawCall: { rawPrompt: [], rawSettings: {} },
      warnings: [],
    }),
  });
}

describe('nested agent tool lists (#32326)', () => {
  it('lists the tool calls and results of a real nested agent as flat payloads', async () => {
    const weather = createTool({
      id: 'weather',
      description: 'Get the weather',
      inputSchema: z.object({ city: z.string() }),
      execute: async () => ({ temp: 21 }),
    });
    const child = new Agent({
      id: 'child',
      name: 'child',
      description: 'Knows the weather',
      instructions: 'x',
      model: callsToolThenAnswers('weather', { city: 'Paris' }),
      tools: { weather },
    });
    const parent = new Agent({
      id: 'parent',
      name: 'parent',
      instructions: 'x',
      model: callsToolThenAnswers('agent-child', { prompt: 'weather in Paris?' }),
      agents: { child },
    });

    const stream = await handleChatStream({
      mastra: new Mastra({ agents: { parent }, logger: false }),
      agentId: 'parent',
      params: { messages: [{ id: 'u1', role: 'user', parts: [{ type: 'text', text: 'hi' }] }] },
    });
    const parts: any[] = [];
    for await (const part of stream as any) parts.push(JSON.parse(JSON.stringify(part)));

    const stepPart: AgentStepDataPart = parts.find(part => part.type === 'data-tool-agent-step');
    const finalPart: AgentDataPart = parts.findLast(part => part.type === 'data-tool-agent');

    expect(finalPart.data.status).toBe('finished');
    for (const step of [stepPart.data.step, finalPart.data.steps[0]!]) {
      expect(step.toolCalls[0]).toMatchObject({ toolName: 'weather', args: { city: 'Paris' } });
      expect(step.staticToolCalls.map(call => call.toolName)).toEqual(['weather']);
      expect(step.staticToolResults.map(result => result.result)).toEqual([{ temp: 21 }]);
      expect(step.dynamicToolCalls).toEqual([]);
      expect(step.dynamicToolResults).toEqual([]);
    }
  });

  it('lists a result without a dynamic flag under the kind of its call', () => {
    const bufferedSteps = new Map<string, any>();
    const send = (type: string, payload: object) =>
      transformAgent({ type, runId: 'run', payload } as any, bufferedSteps) as any;

    send('start', { id: 'child' });
    send('tool-call', { toolCallId: 'd', toolName: 'mcpTool', args: {}, dynamic: true });
    send('tool-call', { toolCallId: 's', toolName: 'weather', args: {} });
    send('tool-result', { toolCallId: 'd', toolName: 'mcpTool', result: 1 });
    send('tool-result', { toolCallId: 's', toolName: 'weather', result: 2 });
    const parts = send('step-finish', {
      stepResult: { reason: 'tool-calls', warnings: [] },
      output: { usage: {} },
      metadata: {},
    });

    const { step } = parts.find((part: any) => part.type === 'data-tool-agent-step').data as AgentStepDataPart['data'];
    expect(step.dynamicToolCalls.map(call => call.toolName)).toEqual(['mcpTool']);
    expect(step.dynamicToolResults.map(result => result.toolName)).toEqual(['mcpTool']);
    expect(step.staticToolCalls.map(call => call.toolName)).toEqual(['weather']);
    expect(step.staticToolResults.map(result => result.toolName)).toEqual(['weather']);
  });
});
