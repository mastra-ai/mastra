import { createOpenAICompatible } from '@ai-sdk/openai-compatible-v6';
import { stepCountIs } from '@internal/ai-sdk-v5';
import { expect, it } from 'vitest';
import { z } from 'zod/v4';
import { SpanType } from '../../../../observability';
import { createTool } from '../../../../tools';
import { runLoopScenario, useLoopScenarioAimock, describeForAllEngines } from '../aimock-scenario';
import { captureOutcomeEvents } from '../outcome-test-utils';
import { createRecordingModel } from '../parity';
import type { ModelTape } from '../parity';
import { SCENARIO_MODEL_ID } from '../types';

/**
 * Scenario: the model returns a valid tool call but reports `stop` as the finish reason.
 *
 * Some providers report `stop` alongside tool calls. The loop must still run the tool and ask the
 * model again with the result, otherwise the run ends with no answer (#33091). `length` and
 * `content-filter` stay terminal: the tool runs, but the model is not asked again.
 */

// Chat-completions wire, so the scripted `finish_reason` reaches the loop as-is.
function chatModel(llm: { url: string }) {
  return createOpenAICompatible({
    name: 'openai-compatible',
    apiKey: 'aimock-test-key',
    baseURL: `${llm.url.replace(/\/+$/, '')}/v1`,
  }).chatModel(SCENARIO_MODEL_ID);
}

function toolMessages(body: unknown): Array<{ role: string; content: unknown }> {
  const messages = (body as { messages?: Array<{ role: string; content: unknown }> } | undefined)?.messages ?? [];
  return messages.filter(message => message.role === 'tool');
}

describeForAllEngines('AIMock scenario: tool calls in a step that finishes with stop', engine => {
  const getMock = useLoopScenarioAimock();

  async function askForTime(finishReason: string) {
    const executions: unknown[] = [];
    const getTime = createTool({
      id: 'getTime',
      description: 'Get the local time for a city',
      inputSchema: z.object({ city: z.string() }),
      execute: async input => {
        executions.push(input);
        return { city: input.city, time: '10:42' };
      },
    });

    const result = await runLoopScenario({
      engine,
      llm: getMock(),
      model: chatModel(getMock()),
      prompt: 'What time is it in Paris?',
      tools: { getTime },
      stopWhen: stepCountIs(5),
      fixtures: llm => {
        llm.on(
          { endpoint: 'chat', hasToolResult: false },
          { toolCalls: [{ id: 'call-time', name: 'getTime', arguments: '{"city":"Paris"}' }], finishReason },
        );
        llm.on(
          { endpoint: 'chat', toolCallId: 'call-time', hasToolResult: true },
          { content: 'It is 10:42 in Paris.' },
        );
      },
    });
    return { ...result, executions };
  }

  it('runs the tool and returns its result to the model (#33091)', async () => {
    const { output, requests, executions } = await askForTime('stop');

    expect(executions).toEqual([{ city: 'Paris' }]);
    expect(requests).toHaveLength(2);
    expect(JSON.stringify(toolMessages(requests[1]!.body))).toContain('10:42');
    expect(await output.text).toBe('It is 10:42 in Paris.');
  });

  it.each([
    { finishReason: 'length', expected: 'length' },
    { finishReason: 'content_filter', expected: 'content-filter' },
  ])('runs the tool but does not ask the model again at a "$expected" finish', async ({ finishReason, expected }) => {
    const { output, requests, executions } = await askForTime(finishReason);

    expect(executions).toEqual([{ city: 'Paris' }]);
    expect(requests).toHaveLength(1);
    expect(await output.finishReason).toBe(expected);
  });
  it('records one provider tool span when the provider result arrives after a stop step (#33091)', async () => {
    const { observability, ended } = captureOutcomeEvents();
    const head = [
      { type: 'stream-start', warnings: [] },
      { type: 'response-metadata', id: 'r', modelId: 'm', timestamp: new Date(0) },
    ];
    const usage = { inputTokens: 1, outputTokens: 1, totalTokens: 2 };
    const tapes: ModelTape[] = [
      [
        ...head,
        { type: 'tool-call', toolCallId: 'call-time', toolName: 'getTime', input: '{"city":"Paris"}' },
        { type: 'tool-call', toolCallId: 'call-search', toolName: 'web_search', input: '{}', providerExecuted: true },
        { type: 'finish', finishReason: 'stop', usage },
      ],
      [
        ...head,
        {
          type: 'tool-result',
          toolCallId: 'call-search',
          toolName: 'web_search',
          result: { hits: 1 },
          providerExecuted: true,
        },
        { type: 'text-start', id: 't' },
        { type: 'text-delta', id: 't', delta: 'It is 10:42 in Paris.' },
        { type: 'text-end', id: 't' },
        { type: 'finish', finishReason: 'stop', usage },
      ],
    ];
    const recording = createRecordingModel({ tapes });
    const getTime = createTool({
      id: 'getTime',
      description: 'Get the local time for a city',
      inputSchema: z.object({ city: z.string() }),
      execute: async input => ({ city: input.city, time: '10:42' }),
    });

    const { output } = await runLoopScenario({
      engine,
      llm: getMock(),
      model: () => recording.model,
      prompt: 'What time is it in Paris?',
      tools: { getTime },
      stopWhen: stepCountIs(5),
      observability,
      afterStream: async () => {
        await expect.poll(() => ended().length).toBeGreaterThan(0);
      },
      fixtures: () => {},
    } as any);

    expect(await output.text).toBe('It is 10:42 in Paris.');
    const providerSpans = ended(SpanType.PROVIDER_TOOL_CALL);
    expect(providerSpans).toHaveLength(1);
    expect(providerSpans[0]!.output).toEqual({ hits: 1 });
  });
});
