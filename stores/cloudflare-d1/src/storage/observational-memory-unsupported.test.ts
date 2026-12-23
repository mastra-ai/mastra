import { Agent } from '@mastra/core/agent';
import type { AgentConfig } from '@mastra/core/agent';
import { ProcessorStepSchema } from '@mastra/core/processors';
import type { Processor, ProcessorWorkflow } from '@mastra/core/processors';
import { InMemoryStore } from '@mastra/core/storage';
import { createMockModel } from '@mastra/core/test-utils/llm-mock';
import { createStep, createWorkflow } from '@mastra/core/workflows';
import { Memory } from '@mastra/memory';
import { Miniflare } from 'miniflare';
import { afterAll, describe, expect, it, vi } from 'vitest';

import { D1Store } from './index';

/**
 * D1 does not support observational memory. Enabling it there must fail loudly instead of
 * running without saving messages, so the user knows to change their config.
 */
describe('Observational memory on D1 (unsupported store)', () => {
  const mf = new Miniflare({
    modules: true,
    script: 'export default {};',
    d1Databases: { TEST_DB: ':memory:' },
  });

  afterAll(async () => {
    await mf.dispose();
  });

  async function createMemory(
    prefix: string,
    { observationalMemory = true, lastMessages }: { observationalMemory?: boolean; lastMessages?: false } = {},
  ) {
    const store = new D1Store({
      id: `d1-om-unsupported-${prefix}`,
      binding: await mf.getD1Database('TEST_DB'),
      tablePrefix: `${prefix}_`,
    });
    return new Memory({
      storage: store,
      options: { observationalMemory: observationalMemory ? { model: 'openai/gpt-4o-mini' } : false, lastMessages },
    });
  }

  const unsupportedError = /Observational memory is enabled, but the storage adapter \w+ does not support it/;

  async function createSupportedOMProcessor() {
    const supportedMemory = new Memory({
      storage: new InMemoryStore(),
      options: { observationalMemory: { model: 'openai/gpt-4o-mini' } },
    });
    const omProcessor = (await supportedMemory.getInputProcessors()).find(p => p.id === 'observational-memory');
    expect(omProcessor).toBeDefined();
    return omProcessor!;
  }

  function createAgent(
    memory: Memory,
    processors: (Processor | ProcessorWorkflow)[] = [],
    // Defaults to the input processors; pass a value to configure the output phase separately.
    outputProcessors: AgentConfig['outputProcessors'] = processors,
  ) {
    const prompts: unknown[] = [];
    const agent = new Agent({
      id: 'om-unsupported-agent',
      name: 'om-unsupported-agent',
      instructions: 'You are a helpful assistant.',
      model: createMockModel({
        mockText: 'Noted.',
        spyGenerate: props => prompts.push(props.prompt),
        spyStream: props => prompts.push(props.prompt),
      }),
      memory,
      inputProcessors: processors,
      outputProcessors,
    });
    return { agent, prompts };
  }

  it('throws when observational memory is configured', async () => {
    const memory = await createMemory('om_config');
    const { agent, prompts } = createAgent(memory);
    const consoleError = vi.spyOn(console, 'error');

    try {
      await expect(
        agent.generate('My favourite colour is teal.', { memory: { thread: 'thread-config', resource: 'user-1' } }),
      ).rejects.toThrow(unsupportedError);
      expect(prompts).toHaveLength(0);
      // The refusal reaches the caller, so it must not also be logged as a crash.
      expect(consoleError).not.toHaveBeenCalled();
    } finally {
      consoleError.mockRestore();
    }
  });

  it('refuses to build an observational-memory processor whose engine stores in D1', async () => {
    // A D1 Memory with observational memory enabled is the only way to get a processor whose engine stores in D1.
    const d1Memory = await createMemory('om_processor_engine');

    await expect(d1Memory.getOutputProcessors()).rejects.toThrow(unsupportedError);
    await expect(d1Memory.getInputProcessors()).rejects.toThrow(unsupportedError);
  });

  it('throws when an output-only observational-memory processor stores observations in D1', async () => {
    // Observational memory is off in the agent's Memory, so only the output processors request it.
    const memory = await createMemory('om_output_only', { observationalMemory: false });
    const d1Memory = await createMemory('om_output_only_engine');
    // Resolved per run, so the output-only processor is built from the D1 Memory when the agent runs.
    const { agent, prompts } = createAgent(memory, [], () => d1Memory.getOutputProcessors());

    await expect(
      agent.generate('My favourite colour is teal.', { memory: { thread: 'thread-output-only', resource: 'user-1' } }),
    ).rejects.toThrow(unsupportedError);
    expect(prompts).toHaveLength(0);
  });

  it('throws when an explicit processor covers only the input phase and config enables observational memory', async () => {
    // The explicit processor replaces the config one in the input phase only; the output phase still
    // needs the config processor, which would store observations in D1.
    const memory = await createMemory('om_input_only');
    const { agent, prompts } = createAgent(memory, [await createSupportedOMProcessor()], []);

    await expect(
      agent.generate('My favourite colour is teal.', { memory: { thread: 'thread-input-only', resource: 'user-1' } }),
    ).rejects.toThrow(unsupportedError);
    expect(prompts).toHaveLength(0);
  });

  it('uses only the explicit processor store when observational memory is also enabled in config', async () => {
    // Config enables observational memory on D1, but a real explicit processor whose engine uses a
    // supported store replaces that default in both phases, so D1 is never used for observations.
    const memory = await createMemory('om_explicit_wins');
    const supportedMemory = new Memory({
      storage: new InMemoryStore(),
      options: { observationalMemory: { model: 'openai/gpt-4o-mini' } },
    });
    const omProcessor = (await supportedMemory.getInputProcessors()).find(p => p.id === 'observational-memory');
    expect(omProcessor).toBeDefined();
    const { agent, prompts } = createAgent(memory, [omProcessor!]);
    const memoryOptions = { thread: 'thread-explicit-wins', resource: 'user-1' };

    await agent.generate('My favourite colour is teal.', { memory: memoryOptions });
    await agent.generate('What is my favourite colour?', { memory: memoryOptions });

    expect(prompts).toHaveLength(2);
    // The explicit processor saved the first turn and loaded it into the second.
    expect(JSON.stringify(prompts[1])).toContain('My favourite colour is teal.');
  });

  it('uses an explicit processor nested in a processor workflow when observational memory is also enabled in config', async () => {
    // Same as above, but the explicit processor runs as a step inside a processor workflow.
    const memory = await createMemory('om_workflow_wins');
    const supportedMemory = new Memory({
      storage: new InMemoryStore(),
      options: { observationalMemory: { model: 'openai/gpt-4o-mini' } },
    });
    const omProcessor = (await supportedMemory.getInputProcessors()).find(p => p.id === 'observational-memory');
    expect(omProcessor).toBeDefined();
    const wrap = (id: string) =>
      createWorkflow({ id, inputSchema: ProcessorStepSchema, outputSchema: ProcessorStepSchema })
        .then(createStep(omProcessor!))
        .commit();
    const { agent, prompts } = createAgent(memory, [wrap('om-input-workflow')], [wrap('om-output-workflow')]);
    const memoryOptions = { thread: 'thread-workflow-wins', resource: 'user-1' };

    await agent.generate('My favourite colour is teal.', { memory: memoryOptions });
    await agent.generate('What is my favourite colour?', { memory: memoryOptions });

    expect(prompts).toHaveLength(2);
    expect(JSON.stringify(prompts[1])).toContain('My favourite colour is teal.');
  });

  it('saves and recalls messages when observational memory is disabled', async () => {
    const memory = await createMemory('om_off', { observationalMemory: false });
    const { agent, prompts } = createAgent(memory);
    const memoryOptions = { thread: 'thread-off', resource: 'user-1' };

    await agent.generate('My favourite colour is teal.', { memory: memoryOptions });
    await agent.generate('What is my favourite colour?', { memory: memoryOptions });

    expect(JSON.stringify(prompts[1])).toContain('My favourite colour is teal.');
  });
});
