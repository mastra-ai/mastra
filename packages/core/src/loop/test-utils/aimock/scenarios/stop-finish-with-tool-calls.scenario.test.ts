import { createOpenAICompatible } from '@ai-sdk/openai-compatible-v6';
import { stepCountIs } from '@internal/ai-sdk-v5';
import { expect, it } from 'vitest';
import { z } from 'zod/v4';
import { createTool } from '../../../../tools';
import { runLoopScenario, useLoopScenarioAimock, describeForAllEngines } from '../aimock-scenario';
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
});
