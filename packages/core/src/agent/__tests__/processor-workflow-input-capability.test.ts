import { convertArrayToReadableStream, MockLanguageModelV2 } from '@internal/ai-sdk-v5/test';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { isProcessorWorkflow } from '../../processors';
import type { Processor } from '../../processors';
import { ProcessorStepSchema } from '../../processors/step-schema';
import { createStep, createWorkflow, Workflow } from '../../workflows';
import { Agent } from '../agent';

function createModel() {
  return new MockLanguageModelV2({
    doStream: async () => ({
      rawCall: { rawPrompt: null, rawSettings: {} },
      warnings: [],
      stream: convertArrayToReadableStream([
        { type: 'stream-start', warnings: [] },
        { type: 'response-metadata', id: 'id-0', modelId: 'mock', timestamp: new Date(0) },
        { type: 'text-start', id: 'text-1' },
        { type: 'text-delta', id: 'text-1', delta: 'ok' },
        { type: 'text-end', id: 'text-1' },
        { type: 'finish', finishReason: 'stop', usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 } },
      ]),
    }),
  });
}

function stepOnly(id: string, events: string[]): Processor {
  return {
    id,
    processInputStep: () => {
      events.push(`${id}:step`);
      return {};
    },
  };
}

async function recordRun(build: (events: string[]) => any[]) {
  const events: string[] = [];
  const originalCreateRun = Workflow.prototype.createRun;
  vi.spyOn(Workflow.prototype, 'createRun').mockImplementation(function (this: Workflow, ...args: any[]) {
    if (this.id === 'test-input-processor') events.push('createRun');
    return (originalCreateRun as any).apply(this, args);
  } as any);
  const agent = new Agent({
    id: 'test',
    name: 'test',
    instructions: 'test',
    model: createModel(),
    inputProcessors: build(events),
  });
  const result = await agent.stream('hello');
  return { events, text: await result.text, agent };
}

describe('step-only input processor workflows', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('skips the initial input run when no processor implements processInput', async () => {
    const { events, text, agent } = await recordRun(events => [stepOnly('a', events), stepOnly('b', events)]);
    expect(text).toBe('ok');
    expect(events).toEqual(['createRun', 'a:step', 'b:step']);
    const [workflow] = await agent.listResolvedInputProcessors();
    expect(isProcessorWorkflow(workflow!) && workflow.__processInput).toBe(false);
  });

  it('still runs both phases when a processor implements processInput', async () => {
    const { events, text } = await recordRun(events => [
      {
        id: 'a',
        processInput: ({ messages }) => {
          events.push('a:input');
          return messages;
        },
        processInputStep: () => {
          events.push('a:step');
          return {};
        },
      } satisfies Processor,
      stepOnly('b', events),
    ]);
    expect(text).toBe('ok');
    expect(events).toEqual(['createRun', 'a:input', 'createRun', 'a:step', 'b:step']);
  });

  it('still runs opaque user workflows nested among step-only processors', async () => {
    const execute = vi.fn(async ({ inputData }) => inputData);
    const opaque = createWorkflow({ id: 'opaque', inputSchema: ProcessorStepSchema, outputSchema: ProcessorStepSchema })
      .then(
        createStep({ id: 'side-effect', inputSchema: ProcessorStepSchema, outputSchema: ProcessorStepSchema, execute }),
      )
      .commit();
    const { events, text } = await recordRun(events => [stepOnly('a', events), opaque]);
    expect(text).toBe('ok');
    expect(events).toEqual(['createRun', 'createRun', 'a:step']);
    expect(execute).toHaveBeenCalledTimes(2);
  });
});
