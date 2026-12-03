import { describe, expect, it } from 'vitest';
import { z } from 'zod/v4';

import { PREPARE_STEP_PROCESSOR_ID } from '../agent/durable/utils/step-tool-manifest';
import { MessageList } from '../agent/message-list';
import { noopLogger } from '../logger';
import { createTool } from '../tools';
import { PrepareStepProcessor } from './processors/prepare-step';
import { getStepToolOrigins, ProcessorRunner } from './runner';
import type { Processor } from './index';

const tool = (id: string) => createTool({ id, description: id, inputSchema: z.object({}), execute: async () => id });

const model = {
  modelId: 'test-model',
  specificationVersion: 'v2',
  provider: 'test',
  doGenerate: async () => ({}),
  doStream: async () => ({}),
} as any;

async function runStep(inputProcessors: Processor[], tools: Record<string, unknown>) {
  const runner = new ProcessorRunner({
    inputProcessors,
    outputProcessors: [],
    logger: noopLogger,
    agentName: 'test-agent',
  });
  const messageList = new MessageList({ threadId: 'thread' });
  messageList.add('hi', 'input');
  const result = await runner.runProcessInputStep({
    messageList,
    stepNumber: 0,
    model,
    steps: [],
    tools: tools as any,
  });
  return { result, origins: getStepToolOrigins(result) };
}

describe('getStepToolOrigins', () => {
  it('records which processor added each step tool', async () => {
    const { result, origins } = await runStep(
      [
        { id: 'adds-search', processInputStep: ({ tools }) => ({ tools: { ...tools, search: tool('search') } }) },
        { id: 'adds-reply', processInputStep: ({ tools }) => ({ tools: { ...tools, reply: tool('reply') } }) },
      ],
      { lookup: tool('lookup') },
    );

    expect(Object.keys(result.tools ?? {})).toEqual(['lookup', 'search', 'reply']);
    expect(origins).toEqual({ search: 'adds-search', reply: 'adds-reply' });
  });

  it('does not attribute tools a processor removed, and a later re-add wins', async () => {
    const { result, origins } = await runStep(
      [
        { id: 'adds-search', processInputStep: ({ tools }) => ({ tools: { ...tools, search: tool('search') } }) },
        { id: 'drops-lookup', processInputStep: ({ tools }) => ({ tools: { search: tools!.search } }) },
        { id: 'readds-lookup', processInputStep: ({ tools }) => ({ tools: { ...tools, lookup: tool('lookup') } }) },
      ],
      { lookup: tool('lookup') },
    );

    expect(Object.keys(result.tools ?? {})).toEqual(['search', 'lookup']);
    expect(origins).toEqual({ search: 'adds-search', lookup: 'readds-lookup' });
  });

  it('attributes a tool a processor replaced under the same name', async () => {
    const { origins } = await runStep(
      [{ id: 'replaces-lookup', processInputStep: ({ tools }) => ({ tools: { ...tools, lookup: tool('lookup') } }) }],
      { lookup: tool('lookup'), keep: tool('keep') },
    );

    expect(origins).toEqual({ lookup: 'replaces-lookup' });
  });

  it('attributes prepareStep tools to the prepare-step processor', async () => {
    const prepareStep = new PrepareStepProcessor({
      prepareStep: ({ tools }) => ({ tools: { ...tools, extra: tool('extra') } }) as any,
    });
    expect(prepareStep.id).toBe(PREPARE_STEP_PROCESSOR_ID);

    const { origins } = await runStep([prepareStep], { lookup: tool('lookup') });

    expect(origins).toEqual({ extra: PREPARE_STEP_PROCESSOR_ID });
  });
});
