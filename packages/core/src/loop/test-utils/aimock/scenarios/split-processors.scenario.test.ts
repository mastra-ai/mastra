import { stepCountIs } from '@internal/ai-sdk-v5';
import { describe, expect } from 'vitest';
import { z } from 'zod';
import type { InputProcessor, OutputProcessor } from '../../../../processors';
import { createTool } from '../../../../tools';
import { runLoopScenario, useLoopScenarioAimock } from '../aimock-scenario';
import { pinLostState } from '../split-pins';

/**
 * Processor state, processor signals and processors passed to `stream()` stay on the instance that
 * started the run (or ran the previous step).
 */
describe('AIMock split pins: processors', () => {
  const getMock = useLoopScenarioAimock();

  const echo = (onExecute?: () => Promise<void>) =>
    createTool({
      id: 'echo',
      description: 'Echo the input',
      inputSchema: z.object({ text: z.string() }),
      execute: async ({ text }) => {
        await onExecute?.();
        return { echoed: text };
      },
    });

  const echoThenAnswer = (llm: ReturnType<typeof getMock>) => {
    llm.on(
      { endpoint: 'chat', hasToolResult: false },
      { toolCalls: [{ id: 'call-echo', name: 'echo', arguments: { text: 'hi' } }] },
    );
    llm.on({ endpoint: 'chat', toolCallId: 'call-echo', hasToolResult: true }, { content: 'Echoed: hi' });
  };

  pinLostState(
    'processorStates',
    'processor state set on one step is seen on the next',
    async engine => {
      const seen: unknown[] = [];
      const stateful: InputProcessor = {
        id: 'stateful',
        processInputStep: async ({ state, stepNumber }) => {
          if (stepNumber === 0) state.firstStep = 'seen';
          else seen.push(state.firstStep);
        },
      };
      await runLoopScenario({
        engine,
        llm: getMock(),
        prompt: 'Echo hi',
        tools: { echo: echo() },
        inputProcessors: [stateful],
        stopWhen: stepCountIs(3),
        fixtures: echoThenAnswer,
      });
      expect(seen).toEqual(['seen']);
    },
    { shape: 'split-handoff' },
  );

  pinLostState(
    'pendingProcessorSignals',
    'a processor signal sent during a tool reaches the next model request (no thread)',
    async engine => {
      const REMINDER = 'Reminder: the api service finished deploying.';
      let send: ((signal: { type: 'reactive'; contents: string }) => Promise<unknown>) | undefined;
      const reminder: InputProcessor = {
        id: 'reminder',
        processInputStep: async ({ sendSignal, stepNumber }) => {
          if (stepNumber === 0) send = sendSignal as typeof send;
        },
      };
      const { requests } = await runLoopScenario({
        engine,
        llm: getMock(),
        prompt: 'Echo hi',
        tools: {
          echo: echo(async () => {
            await send?.({ type: 'reactive', contents: REMINDER });
          }),
        },
        inputProcessors: [reminder],
        stopWhen: stepCountIs(3),
        fixtures: echoThenAnswer,
      });
      // Prerequisite, not the pinned loss: the run must reach a second model request.
      if (requests.length < 2) throw new Error(`expected a second model request, got ${requests.length}`);
      expect(JSON.stringify(requests.slice(1))).toContain(REMINDER);
    },
  );

  pinLostState(
    'outputProcessors',
    'an output processor passed to stream() runs processOutputStep for each step',
    async engine => {
      const steps: number[] = [];
      const perStep: OutputProcessor = {
        id: 'per-step',
        processOutputStep: async ({ stepNumber }) => {
          steps.push(stepNumber);
        },
      };
      await runLoopScenario({
        engine,
        llm: getMock(),
        prompt: 'Echo hi',
        tools: { echo: echo() },
        outputProcessors: [perStep],
        stopWhen: stepCountIs(3),
        fixtures: echoThenAnswer,
      });
      expect(steps).toEqual([0, 1]);
    },
  );
});
