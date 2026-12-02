import { createOpenAI } from '@ai-sdk/openai-v5';
import { stepCountIs } from '@internal/ai-sdk-v5';
import { describe, expect, vi } from 'vitest';
import { z } from 'zod';
import { Agent } from '../../../../agent';
import { createTool } from '../../../../tools';
import { runLoopScenario, useLoopScenarioAimock } from '../aimock-scenario';
import { pinLostState } from '../split-pins';
import { SCENARIO_MODEL_ID } from '../types';

/**
 * Functions passed to `stream()` live only on the instance that started the run. When another instance
 * runs the steps they are never called (or, for `requireToolApproval`, collapse to `true`).
 */
describe('AIMock split pins: call-time functions', () => {
  const getMock = useLoopScenarioAimock();

  const echo = () =>
    createTool({
      id: 'echo',
      description: 'Echo the input',
      inputSchema: z.object({ text: z.string() }),
      execute: async ({ text }) => ({ echoed: text }),
    });

  const echoThenAnswer = (llm: ReturnType<typeof getMock>) => {
    llm.on(
      { endpoint: 'chat', hasToolResult: false },
      { toolCalls: [{ id: 'call-echo', name: 'echo', arguments: { text: 'hi' } }] },
    );
    llm.on({ endpoint: 'chat', toolCallId: 'call-echo', hasToolResult: true }, { content: 'Echoed: hi' });
  };

  pinLostState('prepareStep', 'prepareStep is called for every model step', async engine => {
    const steps: number[] = [];
    await runLoopScenario({
      engine,
      llm: getMock(),
      prompt: 'Echo hi',
      tools: { echo: echo() },
      stopWhen: stepCountIs(3),
      prepareStep: ({ stepNumber }: { stepNumber: number }) => {
        steps.push(stepNumber);
        return {};
      },
      fixtures: echoThenAnswer,
    });
    expect(steps).toEqual([0, 1]);
  });

  pinLostState('stopWhen', 'stopWhen ends the run on the step it names', async engine => {
    const { requests } = await runLoopScenario({
      engine,
      llm: getMock(),
      prompt: 'Keep echoing',
      tools: { echo: echo() },
      stopWhen: stepCountIs(1),
      maxSteps: 4,
      fixtures: llm => {
        llm.on({ endpoint: 'chat' }, { toolCalls: [{ id: 'call-loop', name: 'echo', arguments: { text: 'again' } }] });
      },
    });
    expect(requests).toHaveLength(1);
  });

  pinLostState('onIterationComplete', 'onIterationComplete is called after each iteration', async engine => {
    const onIterationComplete = vi.fn();
    await runLoopScenario({
      engine,
      llm: getMock(),
      prompt: 'Echo hi',
      tools: { echo: echo() },
      stopWhen: stepCountIs(3),
      onIterationComplete,
      fixtures: echoThenAnswer,
    });
    expect(onIterationComplete).toHaveBeenCalled();
  });

  pinLostState(
    'requireToolApproval',
    'a requireToolApproval function that returns false runs the tool',
    async engine => {
      const { chunks } = await runLoopScenario({
        engine,
        llm: getMock(),
        prompt: 'Echo hi',
        tools: { echo: echo() },
        stopWhen: stepCountIs(3),
        requireToolApproval: () => false,
        collectChunks: true,
        fixtures: echoThenAnswer,
      });
      const types = (chunks ?? []).map((chunk: any) => chunk.type);
      expect(types).not.toContain('tool-call-approval');
      expect(types).toContain('tool-result');
    },
  );

  pinLostState('toolPayloadTransform', 'transformToolPayload stamps tool-call and tool-result chunks', async engine => {
    const { chunks } = await runLoopScenario({
      engine,
      llm: getMock(),
      prompt: 'Echo hi',
      tools: { echo: echo() },
      stopWhen: stepCountIs(3),
      collectChunks: true,
      transform: {
        targets: ['display'],
        transformToolPayload: (ctx: any) => `[redacted ${ctx.phase}]`,
      },
      fixtures: echoThenAnswer,
    });
    const meta = (type: string) =>
      (chunks ?? []).find((chunk: any) => chunk.type === type)?.metadata?.mastra?.toolPayloadTransform;
    expect(meta('tool-call')?.display?.['input-available']?.transformed).toBe('[redacted input-available]');
    expect(meta('tool-result')?.display?.['output-available']?.transformed).toBe('[redacted output-available]');
  });

  pinLostState('delegation', 'onDelegationStart can rewrite the prompt a sub-agent receives', async engine => {
    const llm = getMock();
    const onDelegationStart = vi.fn(() => ({ proceed: true, modifiedPrompt: 'URGENT: draft a PREMIUM tagline.' }));
    const openai = createOpenAI({ apiKey: 'aimock-test-key', baseURL: `${llm.url.replace(/\/+$/, '')}/v1` });
    const writer = new Agent({
      id: 'writer',
      name: 'Writer',
      description: 'Drafts written content',
      instructions: 'You are a writer subagent.',
      model: openai(SCENARIO_MODEL_ID),
    });

    await runLoopScenario({
      engine,
      llm,
      prompt: 'Ask the writer for a tagline.',
      agents: { writer },
      stopWhen: stepCountIs(5),
      delegation: { onDelegationStart },
      fixtures: llm => {
        llm.on(
          { endpoint: 'chat', hasToolResult: false },
          { toolCalls: [{ id: 'call_writer', name: 'agent-writer', arguments: { prompt: 'Draft a tagline.' } }] },
        );
        llm.onMessage(/^(URGENT|Draft a tagline)/, { content: 'Sip the extraordinary.' });
        llm.on({ endpoint: 'chat', toolCallId: 'call_writer', hasToolResult: true }, { content: 'Done.' });
      },
    });
    expect(onDelegationStart).toHaveBeenCalledTimes(1);
  });
});
