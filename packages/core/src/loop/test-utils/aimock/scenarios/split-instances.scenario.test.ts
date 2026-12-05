import { createOpenAI } from '@ai-sdk/openai-v5';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { createTool } from '../../../../tools';
import { runLoopScenario, useLoopScenarioAimock } from '../aimock-scenario';
import { SPLIT_ENGINE_VARIANTS } from '../types';
import type { SplitTrace } from '../types';

/**
 * The `split*` variants really run steps on another `Mastra` instance: the instance that starts the run
 * (`A`) reads the stream, and the trace shows which instance ran each model and tool call.
 */
function expectStepOwners(split: SplitTrace | undefined, { modelCalls, tools }: { modelCalls: number; tools: number }) {
  expect(split).toBeDefined();
  const { shape, modelCalls: models, toolCalls, handedOffFrom } = split!;
  expect(models).toHaveLength(modelCalls);
  expect(toolCalls).toHaveLength(tools);
  const toolHosts = toolCalls.map(call => call.host);
  if (shape === 'split') {
    expect(handedOffFrom).toBeUndefined();
    expect(new Set([...models, ...toolHosts])).toEqual(new Set(['B']));
    return;
  }
  const [first, rest] = shape === 'split-handoff' ? ['A', 'B'] : ['B', 'C'];
  expect(handedOffFrom).toBe(first);
  expect(models[0]).toBe(first);
  for (const host of [...models.slice(1), ...toolHosts]) expect(host).toBe(rest);
}

for (const engine of SPLIT_ENGINE_VARIANTS) {
  describe(`AIMock loop scenario: steps on another instance [${engine}]`, () => {
    const getMock = useLoopScenarioAimock();

    it('streams a text answer produced on another instance', async () => {
      const { output, split } = await runLoopScenario({
        engine,
        llm: getMock(),
        prompt: 'Say hello',
        fixtures: llm => {
          llm.on({ endpoint: 'chat' }, { content: 'Hello from the worker.' });
        },
      });

      expect(await output.text).toBe('Hello from the worker.');
      expectStepOwners(split, { modelCalls: 1, tools: 0 });
    });

    it('runs a tool call and the following model call on another instance', async () => {
      const echo = createTool({
        id: 'echo',
        description: 'Echo the input',
        inputSchema: z.object({ value: z.string() }),
        execute: async ({ value }) => `echo:${value}`,
      });

      const { output, split } = await runLoopScenario({
        engine,
        llm: getMock(),
        prompt: 'echo hi',
        tools: { echo },
        fixtures: llm => {
          llm.on(
            { endpoint: 'chat', hasToolResult: false },
            { toolCalls: [{ id: 'call_echo', name: 'echo', arguments: { value: 'hi' } }] },
          );
          llm.on({ endpoint: 'chat', toolCallId: 'call_echo', hasToolResult: true }, { content: 'Echoed: hi' });
        },
      });

      expect(await output.text).toBe('Echoed: hi');
      const result = (await output.toolResults).find(r => r.payload.toolName === 'echo')?.payload;
      expect(result?.result).toBe('echo:hi');
      expectStepOwners(split, { modelCalls: 2, tools: 1 });
    });

    // The handoff wraps the model the agent resolves, so a model given as a function or a fallback
    // list must still run on, and hand off from, the instance the layout names.
    it.each([
      ['a function', (model: unknown) => () => model],
      ['an async function', (model: unknown) => async () => model],
      ['a fallback list', (model: unknown) => [{ id: 'split-model', model, maxRetries: 0 }]],
      ['a fallback list of functions', (model: unknown) => [{ id: 'split-model', model: () => model, maxRetries: 0 }]],
    ])('runs each step on the named instance when the model is %s', async (_label, configure) => {
      const llm = getMock();
      const openai = createOpenAI({ apiKey: 'aimock-test-key', baseURL: `${llm.url.replace(/\/+$/, '')}/v1` });
      const echo = createTool({
        id: 'echo',
        description: 'Echo the input',
        inputSchema: z.object({ value: z.string() }),
        execute: async ({ value }) => `echo:${value}`,
      });

      const { output, split } = await runLoopScenario({
        engine,
        llm,
        prompt: 'echo hi',
        model: configure(openai('gpt-4o-mini')) as any,
        tools: { echo },
        fixtures: llm => {
          llm.on(
            { endpoint: 'chat', hasToolResult: false },
            { toolCalls: [{ id: 'call_echo', name: 'echo', arguments: { value: 'hi' } }] },
          );
          llm.on({ endpoint: 'chat', toolCallId: 'call_echo', hasToolResult: true }, { content: 'Echoed: hi' });
        },
      });

      expect(await output.text).toBe('Echoed: hi');
      expectStepOwners(split, { modelCalls: 2, tools: 1 });
    });
  });
}
