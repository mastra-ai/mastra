/**
 * Declarative `agent` / `tool` / `mapping` step entries.
 *
 * These tests cover the first-class declarative variants of the workflow
 * step-graph: their construction (serialized graph shape), the interpreter that
 * materializes them into runnable steps, the shared helpers, and end-to-end
 * runtime behavior across both execution engines.
 */
import { MockLanguageModelV1, simulateReadableStream } from '@internal/ai-sdk-v4/test';
import { convertArrayToReadableStream, MockLanguageModelV2 } from '@internal/ai-sdk-v5/test';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod/v4';
import { Agent } from '../../agent';
import { createDurableAgent } from '../../agent/durable/create-durable-agent';
import { Mastra } from '../../mastra';
import { InMemoryStore } from '../../storage';
import { createTool } from '../../tools';
import { createWorkflow } from '../create';
import { DefaultExecutionEngine } from '../default';
import { createStep as createEventedStep } from '../evented/workflow';
import type { SerializedStepFlowEntry } from '../types';
import { getSingleStepEntryId, getStepIds, isSingleStepEntry } from '../utils';
import { createStep } from '../workflow';

type Engine = { name: 'default' | 'evented'; evented: boolean };

const ENGINES: Engine[] = [
  { name: 'default', evented: false },
  { name: 'evented', evented: true },
];

function textAgent(id: string, response: string, durable: boolean = false) {
  return new Agent({
    durable,
    id,
    name: id,
    instructions: 'You echo a fixed response.',
    model: new MockLanguageModelV2({
      doStream: async () => ({
        rawCall: { rawPrompt: null, rawSettings: {} },
        warnings: [],
        stream: convertArrayToReadableStream([
          { type: 'stream-start', warnings: [] },
          { type: 'text-start', id: 'text-1' },
          { type: 'text-delta', id: 'text-1', delta: response },
          { type: 'text-end', id: 'text-1' },
          { type: 'finish', finishReason: 'stop', usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 } },
        ]),
      }),
    }),
  });
}

const doubleTool = createTool({
  id: 'double-tool',
  description: 'Doubles a number',
  inputSchema: z.object({ value: z.number() }),
  outputSchema: z.object({ doubled: z.number() }),
  execute: async ({ value }) => ({ doubled: value * 2 }),
});

describe('declarative step entries - construction & serialized graph shape', () => {
  it('.agent() pushes a declarative agent entry', () => {
    const agent = textAgent('writer', 'hi');
    const wf = createWorkflow({ id: 'wf-agent', inputSchema: z.object({ prompt: z.string() }), outputSchema: z.any() })
      .agent(agent)
      .commit();

    const entry = wf.serializedStepGraph[0] as Extract<SerializedStepFlowEntry, { type: 'agent' }>;
    expect(entry.type).toBe('agent');
    expect(entry.id).toBe('writer');
    expect(entry.agentId).toBe('writer');
  });

  it('.tool() pushes a declarative tool entry', () => {
    const wf = createWorkflow({ id: 'wf-tool', inputSchema: z.object({ value: z.number() }), outputSchema: z.any() })
      .tool(doubleTool)
      .commit();

    const entry = wf.serializedStepGraph[0] as Extract<SerializedStepFlowEntry, { type: 'tool' }>;
    expect(entry.type).toBe('tool');
    expect(entry.id).toBe('double-tool');
    expect(entry.toolId).toBe('double-tool');
  });

  it('.map() pushes a declarative mapping entry', () => {
    const wf = createWorkflow({ id: 'wf-map', inputSchema: z.object({ value: z.number() }), outputSchema: z.any() })
      .map(async ({ inputData }) => ({ value: inputData.value + 1 }))
      .commit();

    const entry = wf.serializedStepGraph[0] as Extract<SerializedStepFlowEntry, { type: 'mapping' }>;
    expect(entry.type).toBe('mapping');
    expect(typeof entry.mapConfig).toBe('string');
  });

  it('.agent() supports a separate step id distinct from agentId', () => {
    const agent = textAgent('shared-agent', 'hi');
    const wf = createWorkflow({ id: 'wf-sep', inputSchema: z.object({ prompt: z.string() }), outputSchema: z.any() })
      .agent(agent, undefined, { id: 'first' })
      .map(async () => ({ prompt: 'again' }))
      .agent(agent, undefined, { id: 'second' })
      .commit();

    const agentEntries = wf.serializedStepGraph.filter(e => e.type === 'agent') as Extract<
      SerializedStepFlowEntry,
      { type: 'agent' }
    >[];
    expect(agentEntries.map(e => e.id)).toEqual(['first', 'second']);
    expect(agentEntries.every(e => e.agentId === 'shared-agent')).toBe(true);
  });

  it('.then(createStep(agent)) emits an agent entry (option B)', () => {
    const agent = textAgent('opt-b-agent', 'hi');
    const wf = createWorkflow({
      id: 'wf-then-agent',
      inputSchema: z.object({ prompt: z.string() }),
      outputSchema: z.any(),
    })
      .then(createStep(agent))
      .commit();

    expect(wf.serializedStepGraph[0]!.type).toBe('agent');
  });

  it('.then(createStep(tool)) emits a tool entry (option B)', () => {
    const wf = createWorkflow({
      id: 'wf-then-tool',
      inputSchema: z.object({ value: z.number() }),
      outputSchema: z.any(),
    })
      .then(createStep(doubleTool))
      .commit();

    expect(wf.serializedStepGraph[0]!.type).toBe('tool');
  });

  it('.then(createStep(tool)) detects spread-copied tools via the marker symbol', () => {
    // `resolveStoredToolProviders` renames tools with `{ ...tool, id }`, which
    // loses the Tool prototype; the shared marker symbol must still be honored.
    const spreadCopy = { ...doubleTool, id: 'renamed-double' } as unknown as typeof doubleTool;
    const wf = createWorkflow({
      id: 'wf-then-spread-tool',
      inputSchema: z.object({ value: z.number() }),
      outputSchema: z.any(),
    })
      .then(createStep(spreadCopy))
      .commit();

    const entry = wf.serializedStepGraph[0] as Extract<SerializedStepFlowEntry, { type: 'tool' }>;
    expect(entry.type).toBe('tool');
    expect(entry.id).toBe('renamed-double');
  });

  it('the evented module createStep() also detects spread-copied tools', async () => {
    // `@mastra/core/workflows/evented` exports its own `createStep` with a
    // duplicate set of guards, so it needs the same marker-based detection.
    const spreadCopy = { ...doubleTool, id: 'evented-renamed-double' } as unknown as typeof doubleTool;
    const step = createEventedStep(spreadCopy);

    expect(step.component).toBe('TOOL');
    expect(step.id).toBe('evented-renamed-double');

    // Without marker detection this falls through to the StepParams branch,
    // whose execute hands the whole params object to the tool as its input.
    const output = await step.execute({ inputData: { value: 5 } } as any);
    expect(output).toEqual({ doubled: 10 });
  });

  it('agent/tool nested in .parallel() serialize as declarative child entries', () => {
    const agent = textAgent('par-agent', 'hi');
    const wf = createWorkflow({
      id: 'wf-parallel',
      inputSchema: z.object({ prompt: z.string() }),
      outputSchema: z.any(),
    })
      .parallel([createStep(agent), createStep(doubleTool)])
      .commit();

    const parallel = wf.serializedStepGraph[0] as Extract<SerializedStepFlowEntry, { type: 'parallel' }>;
    expect(parallel.type).toBe('parallel');
    expect(parallel.steps.map(s => s.type).sort()).toEqual(['agent', 'tool']);
  });
});

describe('per-type execute methods', () => {
  function makeEngine(mastra?: Mastra) {
    return new DefaultExecutionEngine({
      mastra,
      options: { validateInputs: true, shouldPersistSnapshot: () => false },
    });
  }

  it('executeAgent throws a clear error when the agent id cannot be resolved', async () => {
    const engine = makeEngine(new Mastra({ logger: false }));
    await expect(engine.executeAgent({ entry: { type: 'agent', id: 'a', agentId: 'missing' } } as any)).rejects.toThrow(
      /missing/,
    );
  });

  it('executeTool throws a clear error when the tool id cannot be resolved', async () => {
    const engine = makeEngine(new Mastra({ logger: false }));
    await expect(
      engine.executeTool({ entry: { type: 'tool', id: 't', toolId: 'missing-tool' } } as any),
    ).rejects.toThrow(/missing-tool/);
  });
});

describe('single step-like helpers', () => {
  const step = createStep({ id: 's', inputSchema: z.any(), outputSchema: z.any(), execute: async () => ({}) });

  it('isSingleStepEntry is true for step/agent/tool/mapping', () => {
    expect(isSingleStepEntry({ type: 'step', step })).toBe(true);
    expect(isSingleStepEntry({ type: 'agent', id: 'a', agentId: 'a' })).toBe(true);
    expect(isSingleStepEntry({ type: 'tool', id: 't', toolId: 't' })).toBe(true);
    expect(isSingleStepEntry({ type: 'mapping', id: 'm', mapConfig: async () => ({}) })).toBe(true);
  });

  it('isSingleStepEntry is false for control-flow entries', () => {
    expect(isSingleStepEntry({ type: 'parallel', steps: [] })).toBe(false);
    expect(isSingleStepEntry({ type: 'sleep', id: 'x', duration: 1 })).toBe(false);
  });

  it('getSingleStepEntryId reads the wrapped step id or the entry id', () => {
    expect(getSingleStepEntryId({ type: 'step', step })).toBe('s');
    expect(getSingleStepEntryId({ type: 'agent', id: 'agent-step', agentId: 'a' })).toBe('agent-step');
  });

  it('getStepIds reads declarative ids for top-level and nested entries', () => {
    expect(getStepIds({ type: 'agent', id: 'a', agentId: 'x' })).toEqual(['a']);
    expect(getStepIds({ type: 'mapping', id: 'm', mapConfig: async () => ({}) })).toEqual(['m']);
    expect(
      getStepIds({
        type: 'parallel',
        steps: [
          { type: 'agent', id: 'a', agentId: 'x' },
          { type: 'tool', id: 't', toolId: 'y' },
        ],
      }),
    ).toEqual(['a', 't']);
  });
});

describe.each(ENGINES)('declarative step runtime ($name engine)', ({ evented }) => {
  beforeEach(() => {
    if (evented) {
      process.env.MASTRA_EVENTED_EXECUTION = 'true';
    } else {
      delete process.env.MASTRA_EVENTED_EXECUTION;
    }
  });
  afterEach(() => {
    delete process.env.MASTRA_EVENTED_EXECUTION;
  });

  function bind(
    workflow: ReturnType<typeof createWorkflow>,
    extra?: { agents?: Record<string, Agent>; tools?: Record<string, any> },
  ) {
    const mastra = new Mastra({
      workflows: { [workflow.id]: workflow },
      agents: extra?.agents,
      tools: extra?.tools,
      storage: new InMemoryStore(),
      logger: false,
    });
    workflow.__registerMastra(mastra);
    return mastra;
  }

  it('.map() transforms data', async () => {
    const wf = createWorkflow({ id: 'rt-map', inputSchema: z.object({ value: z.number() }), outputSchema: z.any() })
      .map(async ({ inputData }) => ({ doubled: inputData.value * 2 }))
      .commit();
    bind(wf);

    const run = await wf.createRun();
    const result = await run.start({ inputData: { value: 21 } });
    expect(result.status).toBe('success');
    if (result.status === 'success') {
      expect(result.result).toEqual({ doubled: 42 });
    }
  });

  it('.tool() executes the tool and validates output', async () => {
    const wf = createWorkflow({ id: 'rt-tool', inputSchema: z.object({ value: z.number() }), outputSchema: z.any() })
      .tool(doubleTool)
      .commit();
    bind(wf);

    const run = await wf.createRun();
    const result = await run.start({ inputData: { value: 5 } });
    expect(result.status).toBe('success');
    if (result.status === 'success') {
      expect((result.steps['double-tool'] as any).output).toEqual({ doubled: 10 });
    }
  });

  it('.tool() forwards updateState to the tool', async () => {
    const stateTool = createTool({
      id: 'state-tool',
      description: 'Writes workflow state',
      inputSchema: z.object({}),
      outputSchema: z.any(),
      execute: async (_input, context) => {
        await context.workflow!.updateState({ b: 2 });
        return { seen: await context.workflow!.getState() };
      },
    });
    const wf = createWorkflow({
      id: 'rt-tool-update-state',
      inputSchema: z.object({}),
      outputSchema: z.any(),
      stateSchema: z.object({ a: z.number(), b: z.number() }),
    })
      .tool(stateTool)
      .commit();
    bind(wf);

    const run = await wf.createRun();
    const result = await run.start({ inputData: {}, initialState: { a: 1, b: 1 } });
    expect(result.status).toBe('success');
    if (result.status === 'success') {
      expect((result.steps['state-tool'] as any).output).toEqual({ seen: { a: 1, b: 2 } });
    }
  });

  it.each([
    { factory: 'default', createToolStep: createStep },
    { factory: 'evented', createToolStep: createEventedStep },
  ])(
    'streams progress from a tool used as a workflow step with the $factory factory (#28564, #29164)',
    async ({ createToolStep }) => {
      const progressTool = createTool({
        id: 'progress-tool',
        description: 'Doubles a number while reporting progress',
        inputSchema: z.object({ value: z.number() }),
        outputSchema: z.object({ doubled: z.number() }),
        execute: async ({ value }, context) => {
          await context.writer?.custom({ type: 'data-progress', data: { value } });
          return { doubled: value * 2 };
        },
      });
      const wf = createWorkflow({
        id: 'rt-progress-tool',
        inputSchema: z.object({ value: z.number() }),
        outputSchema: z.object({ doubled: z.number() }),
      })
        .then(createToolStep(progressTool))
        .commit();
      bind(wf);

      const run = await wf.createRun();
      const events = [];
      for await (const event of run.stream({ inputData: { value: 5 } }).fullStream) {
        events.push(event);
      }

      expect(events).toContainEqual(expect.objectContaining({ type: 'data-progress', data: { value: 5 } }));
      expect(events).toContainEqual(expect.objectContaining({ type: 'workflow-finish' }));
    },
  );

  it('createStep() of a spread-copied tool executes with (inputData, context)', async () => {
    // Without marker-based detection the spread copy falls through to the
    // StepParams branch, whose execute passes the whole params object as the
    // tool input — the tool then fails input validation.
    const spreadCopy = { ...doubleTool, id: 'renamed-double' } as unknown as typeof doubleTool;
    const wf = createWorkflow({
      id: 'rt-spread-tool',
      inputSchema: z.object({ value: z.number() }),
      outputSchema: z.any(),
    })
      .then(createStep(spreadCopy))
      .commit();
    bind(wf);

    const run = await wf.createRun();
    const result = await run.start({ inputData: { value: 5 } });
    expect(result.status).toBe('success');
    if (result.status === 'success') {
      expect((result.steps['renamed-double'] as any).output).toEqual({ doubled: 10 });
    }
  });

  it('.agent() executes the agent and returns { text }', async () => {
    const agent = textAgent('rt-agent', 'hello world');
    const wf = createWorkflow({
      id: 'rt-agent-wf',
      inputSchema: z.object({ prompt: z.string() }),
      outputSchema: z.any(),
    })
      .agent(agent)
      .commit();
    bind(wf, { agents: { 'rt-agent': agent } });

    const run = await wf.createRun();
    const result = await run.start({ inputData: { prompt: 'say hi' } });
    expect(result.status).toBe('success');
    if (result.status === 'success') {
      expect((result.steps['rt-agent'] as any).output.text).toBe('hello world');
    }
  });

  it('createStep() runs a durable: true agent without a checkpoint execution wrapper', async () => {
    const agent = textAgent('rt-flag-agent', 'durable response', true);
    const wf = createWorkflow({
      id: 'rt-flag-agent-wf',
      inputSchema: z.object({ prompt: z.string() }),
      outputSchema: z.any(),
    })
      .then(createStep(agent))
      .commit();
    const mastra = bind(wf, { agents: { customRegistrationKey: agent } });
    const registered = mastra.getAgentById(agent.id);
    expect(registered).toBe(agent);
    expect(registered.hasResumableStreams()).toBe(true);

    const run = await wf.createRun();
    const result = await run.start({ inputData: { prompt: 'say hi' } });
    expect(result.status).toBe('success');
    if (result.status === 'success') {
      expect(result.result).toEqual({ text: 'durable response' });
    }
  });

  it.each([false, true])(
    'createStep() keeps a plain agent (durable: %s) plain when an explicit durable wrapper of it is registered',
    async durableStreams => {
      const base = textAgent('explicit-wrapper-agent', 'plain response', durableStreams);
      const durable = createDurableAgent({ agent: base, cleanupTimeoutMs: 0 });
      const wf = createWorkflow({
        id: 'explicit-wrapper-agent-wf',
        inputSchema: z.object({ prompt: z.string() }),
        outputSchema: z.any(),
      })
        .then(createStep(base))
        .commit();
      const mastra = bind(wf, { agents: { durable } });
      const wrapperStream = vi.spyOn(mastra.getAgentById(base.id), 'stream');

      const run = await wf.createRun();
      const result = await run.start({ inputData: { prompt: 'say hi' } });
      expect(result.status).toBe('success');
      expect(wrapperStream).not.toHaveBeenCalled();
      if (result.status === 'success') {
        expect(result.result).toEqual({ text: 'plain response' });
      }
    },
  );

  describe('.agent() on a durable agent', () => {
    function durableStep(id: string, response: string, options?: Record<string, unknown>) {
      const durable = createDurableAgent({ agent: textAgent(id, response), cleanupTimeoutMs: 0 });
      const wf = createWorkflow({
        id: `${id}-wf`,
        inputSchema: z.object({ prompt: z.string() }),
        outputSchema: z.any(),
      })
        .agent(durable, options as any)
        .commit();
      const mastra = bind(wf, { agents: { durable } });
      return { wf, warn: vi.spyOn(mastra.getLogger(), 'warn') };
    }

    it('reads the result from the output without passing the agent an onFinish', async () => {
      const { wf, warn } = durableStep('durable-step-agent', 'durable response');

      const result = await (await wf.createRun()).start({ inputData: { prompt: 'say hi' } });

      expect(result.status).toBe('success');
      if (result.status === 'success') expect(result.result).toEqual({ text: 'durable response' });
      expect(warn).not.toHaveBeenCalledWith(expect.stringContaining('onFinish'));
    });

    it('passes on the onFinish the step was given, once', async () => {
      const onFinish = vi.fn();
      const { wf } = durableStep('durable-step-on-finish', 'durable response', { onFinish });

      const result = await (await wf.createRun()).start({ inputData: { prompt: 'say hi' } });

      expect(result.status).toBe('success');
      expect(onFinish).toHaveBeenCalledTimes(1);
      expect(onFinish.mock.calls[0]![0].text).toBe('durable response');
    });

    it('returns the structured object', async () => {
      const { wf } = durableStep('durable-step-structured', '{"answer":"yes"}', {
        structuredOutput: { schema: z.object({ answer: z.string() }) },
      });

      const result = await (await wf.createRun()).start({ inputData: { prompt: 'say hi' } });

      expect(result.status).toBe('success');
      if (result.status === 'success') expect(result.result).toEqual({ answer: 'yes' });
    });
  });

  it.each([true, { executionEngine: 'default' }, { executionEngine: 'evented' }] as const)(
    'createStep() preserves agent config on a legacy v1 model with durable: %j',
    async durable => {
      const processInput = vi.fn(({ messages }: any) => messages);
      const agent = new Agent({
        id: 'v1-durable-agent',
        name: 'v1-durable-agent',
        instructions: 'test',
        durable,
        inputProcessors: [{ id: 'spy-input', processInput }],
        model: new MockLanguageModelV1({
          doStream: async () => ({
            stream: simulateReadableStream({
              initialDelayInMs: 0,
              chunkDelayInMs: 0,
              chunks: [
                { type: 'text-delta', textDelta: 'legacy response' },
                { type: 'finish', finishReason: 'stop', usage: { promptTokens: 1, completionTokens: 1 } },
              ],
            }),
            rawCall: { rawPrompt: [], rawSettings: {} },
          }),
        }),
      });
      const wf = createWorkflow({
        id: 'v1-durable-agent-wf',
        inputSchema: z.object({ prompt: z.string() }),
        outputSchema: z.any(),
      })
        .then(createStep(agent))
        .commit();
      const mastra = bind(wf, { agents: { agent } });
      const warn = vi.spyOn(mastra.getLogger(), 'warn');

      const run = await wf.createRun();
      const result = await run.start({ inputData: { prompt: 'say hi' } });
      expect(result.status).toBe('success');
      expect(processInput).toHaveBeenCalled();
      const legacyWarning = expect.stringContaining('uses a legacy v1 model');
      if (durable === true) {
        expect(warn).not.toHaveBeenCalledWith(legacyWarning);
      } else {
        expect(warn).toHaveBeenCalledWith(legacyWarning);
      }
      if (result.status === 'success') {
        expect(result.result).toEqual({ text: 'legacy response' });
      }
    },
  );

  it('createStep() runs a resumable agent from another Mastra without demanding a durable wrapper', async () => {
    const agent = textAgent('other-mastra-agent', 'plain response', true);
    new Mastra({ agents: { agent }, logger: false });
    const wf = createWorkflow({
      id: 'other-mastra-agent-wf',
      inputSchema: z.object({ prompt: z.string() }),
      outputSchema: z.any(),
    })
      .then(createStep(agent))
      .commit();
    const mastra = bind(wf);
    const warn = vi.spyOn(mastra.getLogger(), 'warn');

    const run = await wf.createRun();
    const result = await run.start({ inputData: { prompt: 'say hi' } });
    expect(result.status).toBe('success');
    expect(warn).not.toHaveBeenCalledWith(expect.stringContaining('no durable wrapper for it is registered'));
    if (result.status === 'success') {
      expect(result.result).toEqual({ text: 'plain response' });
    }
  });

  it('createStep() keeps an unrelated agent that shares an id with a registered durable agent', async () => {
    const registered = textAgent('shared-id-agent', 'registered response', true);
    const unrelated = textAgent('shared-id-agent', 'unrelated response');
    const wf = createWorkflow({
      id: 'shared-id-agent-wf',
      inputSchema: z.object({ prompt: z.string() }),
      outputSchema: z.any(),
    })
      .then(createStep(unrelated))
      .commit();
    const mastra = bind(wf, { agents: { registered } });
    const wrapperStream = vi.spyOn(mastra.getAgentById(registered.id), 'stream');

    const run = await wf.createRun();
    const result = await run.start({ inputData: { prompt: 'say hi' } });
    expect(result.status).toBe('success');
    expect(wrapperStream).not.toHaveBeenCalled();
    if (result.status === 'success') {
      expect(result.result).toEqual({ text: 'unrelated response' });
    }
  });

  it('createStep() executes a durable agent and returns { text }', async () => {
    const durableAgent = createDurableAgent({
      agent: textAgent('rt-durable-agent', 'durable response'),
      cleanupTimeoutMs: 0,
    });
    const wf = createWorkflow({
      id: 'rt-durable-agent-wf',
      inputSchema: z.object({ prompt: z.string() }),
      outputSchema: z.any(),
    })
      .then(createStep(durableAgent))
      .commit();
    bind(wf, { agents: { 'rt-durable-agent': durableAgent } });

    const run = await wf.createRun();
    const result = await run.start({ inputData: { prompt: 'say hi' } });
    expect(result.status).toBe('success');
    if (result.status === 'success') {
      expect((result.steps['rt-durable-agent'] as any).output).toEqual({ text: 'durable response' });
    }
  });

  it('resolves a string-id agent from the Mastra registry at execution', async () => {
    const agent = textAgent('registered-agent', 'from registry');
    const wf = createWorkflow({ id: 'rt-strid', inputSchema: z.object({ prompt: z.string() }), outputSchema: z.any() })
      .agent('registered-agent')
      .commit();
    bind(wf, { agents: { 'registered-agent': agent } });

    const run = await wf.createRun();
    const result = await run.start({ inputData: { prompt: 'hi' } });
    expect(result.status).toBe('success');
    if (result.status === 'success') {
      expect((result.steps['registered-agent'] as any).output.text).toBe('from registry');
    }
  });

  it('resolves an agent by id when its Mastra registration key differs', async () => {
    const agent = textAgent('registered-agent-id', 'from agent id');
    const wf = createWorkflow({
      id: 'rt-agent-id',
      inputSchema: z.object({ prompt: z.string() }),
      outputSchema: z.any(),
    })
      .agent('registered-agent-id')
      .commit();
    bind(wf, { agents: { registeredAgentKey: agent } });

    const run = await wf.createRun();
    const result = await run.start({ inputData: { prompt: 'hi' } });
    expect(result.status).toBe('success');
    if (result.status === 'success') {
      expect((result.steps['registered-agent-id'] as any).output.text).toBe('from agent id');
    }
  });

  it('resolves a string-id tool from the Mastra registry at execution', async () => {
    const wf = createWorkflow({
      id: 'rt-strid-tool',
      inputSchema: z.object({ value: z.number() }),
      outputSchema: z.any(),
    })
      .tool('registered-tool')
      .commit();
    bind(wf, { tools: { 'registered-tool': doubleTool } });

    const run = await wf.createRun();
    const result = await run.start({ inputData: { value: 5 } });
    expect(result.status).toBe('success');
    if (result.status === 'success') {
      expect((result.steps['registered-tool'] as any).output).toEqual({ doubled: 10 });
    }
  });

  it('surfaces a clear error when a string-id tool is not registered on Mastra', async () => {
    const wf = createWorkflow({
      id: 'rt-strid-tool-missing',
      inputSchema: z.object({ value: z.number() }),
      outputSchema: z.any(),
    })
      .tool('nope')
      .commit();
    bind(wf);

    const run = await wf.createRun();
    await expect(run.start({ inputData: { value: 1 } })).rejects.toThrow(/nope/);
  });

  it('runs the same agent twice under distinct step ids', async () => {
    const agent = textAgent('twice-agent', 'echo');
    const wf = createWorkflow({ id: 'rt-twice', inputSchema: z.object({ prompt: z.string() }), outputSchema: z.any() })
      .agent(agent, undefined, { id: 'first' })
      .map(async () => ({ prompt: 'again' }))
      .agent(agent, undefined, { id: 'second' })
      .commit();
    bind(wf, { agents: { 'twice-agent': agent } });

    const run = await wf.createRun();
    const result = await run.start({ inputData: { prompt: 'hi' } });
    expect(result.status).toBe('success');
    if (result.status === 'success') {
      expect((result.steps['first'] as any).output.text).toBe('echo');
      expect((result.steps['second'] as any).output.text).toBe('echo');
    }
  });

  it('executes a tool nested in .parallel()', async () => {
    const passthrough = createStep({
      id: 'passthrough',
      inputSchema: z.object({ value: z.number() }),
      outputSchema: z.object({ value: z.number() }),
      execute: async ({ inputData }) => ({ value: inputData.value }),
    });
    const wf = createWorkflow({
      id: 'rt-parallel',
      inputSchema: z.object({ value: z.number() }),
      outputSchema: z.any(),
    })
      .parallel([createStep(doubleTool), passthrough])
      .commit();
    bind(wf);

    const run = await wf.createRun();
    const result = await run.start({ inputData: { value: 4 } });
    expect(result.status).toBe('success');
    if (result.status === 'success') {
      expect((result.steps['double-tool'] as any).output).toEqual({ doubled: 8 });
      expect((result.steps['passthrough'] as any).output).toEqual({ value: 4 });
    }
  });

  it('executes an agent nested in .parallel() via per-type child dispatch', async () => {
    const agent = textAgent('par-rt-agent', 'parallel hi');
    const passthrough = createStep({
      id: 'par-passthrough',
      inputSchema: z.object({ prompt: z.string(), value: z.number() }),
      outputSchema: z.object({ value: z.number() }),
      execute: async ({ inputData }) => ({ value: inputData.value }),
    });
    const wf = createWorkflow({
      id: 'rt-parallel-agent',
      inputSchema: z.object({ prompt: z.string(), value: z.number() }),
      outputSchema: z.any(),
    })
      .parallel([createStep(agent), passthrough])
      .commit();
    bind(wf, { agents: { 'par-rt-agent': agent } });

    const run = await wf.createRun();
    const result = await run.start({ inputData: { prompt: 'hi', value: 7 } });
    expect(result.status).toBe('success');
    if (result.status === 'success') {
      expect((result.steps['par-rt-agent'] as any).output.text).toBe('parallel hi');
      expect((result.steps['par-passthrough'] as any).output).toEqual({ value: 7 });
    }
  });
});

/**
 * The evented engine schedules every entry — including declarative agent / tool /
 * mapping entries — through the generic `workflow.step.run` event and resolves the
 * entry type from the graph at execution time. These tests drive the
 * `WorkflowEventProcessor` directly (via `handleWorkflowEvent`, pumping the
 * `workflows` topic) since the env-gated leg above runs the default engine.
 */
describe('evented engine - declarative entries', () => {
  function bindEvented(workflow: ReturnType<typeof createWorkflow>, extra?: { agents?: Record<string, Agent> }) {
    const mastra = new Mastra({
      workflows: { [workflow.id]: workflow },
      agents: extra?.agents,
      storage: new InMemoryStore(),
      logger: false,
    });
    workflow.__registerMastra(mastra);
    return mastra;
  }

  // Publish workflow.start and synchronously pump every follow-up `workflows`
  // event back through the processor until the run drains, collecting event
  // types and the final `workflow.end` result.
  async function driveEvented(mastra: Mastra, workflowId: string, runId: string, inputData: any) {
    const seen: string[] = [];
    const pending: any[] = [];
    let endResult: any;
    await mastra.pubsub.subscribe('workflows', async (event: any) => {
      seen.push(event.type);
      pending.push(event);
      if (event.type === 'workflow.end') {
        endResult = event.data?.prevResult;
      }
    });
    await mastra.pubsub.publish('workflows', {
      type: 'workflow.start',
      runId,
      data: {
        workflowId,
        runId,
        executionPath: [0],
        stepResults: {},
        prevResult: { status: 'success', output: inputData },
        activeSteps: {},
        requestContext: {},
      },
    });
    let guard = 0;
    while (pending.length && guard++ < 2000) {
      await mastra.handleWorkflowEvent(pending.shift());
    }
    return { seen, endResult };
  }

  it('executes a .map() step through the generic workflow.step.run event', async () => {
    const wf = createWorkflow({ id: 'ev-map', inputSchema: z.object({ value: z.number() }), outputSchema: z.any() })
      .map(async ({ inputData }) => ({ doubled: inputData.value * 2 }))
      .commit();
    const mastra = bindEvented(wf);

    const { seen, endResult } = await driveEvented(mastra, 'ev-map', 'run-map', { value: 21 });

    expect(seen).toContain('workflow.step.run');
    expect(seen).toContain('workflow.end');
    expect(endResult?.output).toEqual({ doubled: 42 });
  });

  it('executes a .agent() step through the generic workflow.step.run event', async () => {
    const agent = textAgent('ev-agent', 'hi');
    const wf = createWorkflow({
      id: 'ev-agent-wf',
      inputSchema: z.object({ prompt: z.string() }),
      outputSchema: z.any(),
    })
      .agent(agent)
      .commit();
    const mastra = bindEvented(wf, { agents: { 'ev-agent': agent } });

    const { seen, endResult } = await driveEvented(mastra, 'ev-agent-wf', 'run-agent', { prompt: 'hi' });

    expect(seen).toContain('workflow.step.run');
    expect(seen).toContain('workflow.end');
    expect(endResult?.output?.text).toBe('hi');
  });

  it.each([
    { factory: 'default', createAgentStep: createStep },
    { factory: 'evented', createAgentStep: createEventedStep },
  ])('runs a durable: true plain agent with the $factory factory', async ({ createAgentStep }) => {
    const agent = textAgent('ev-flag-agent', 'durable response', true);
    const wf = createWorkflow({
      id: 'ev-flag-agent-wf',
      inputSchema: z.object({ prompt: z.string() }),
      outputSchema: z.any(),
    })
      .then(createAgentStep(agent))
      .commit();
    const mastra = bindEvented(wf, { agents: { customRegistrationKey: agent } });
    const registered = mastra.getAgentById(agent.id);
    expect(registered).toBe(agent);
    expect(registered.hasResumableStreams()).toBe(true);

    const { seen, endResult } = await driveEvented(mastra, wf.id, 'run-flag-agent', { prompt: 'say hi' });

    expect(seen).toContain('workflow.step.run');
    expect(endResult?.status).toBe('success');
    expect(endResult?.output).toEqual({ text: 'durable response' });
  });

  it('executes and cleans up a durable agent evented createStep', async () => {
    const durableAgent = createDurableAgent({
      agent: textAgent('ev-durable-agent', 'durable response'),
      cleanupTimeoutMs: 0,
    });
    const originalStream = durableAgent.stream.bind(durableAgent);
    let cleanup: ReturnType<typeof vi.fn> | undefined;
    vi.spyOn(durableAgent, 'stream').mockImplementation((async (...args: any[]) => {
      const result = await (originalStream as any)(...args);
      cleanup = vi.fn(result.cleanup);
      return { ...result, cleanup };
    }) as any);
    const wf = createWorkflow({
      id: 'ev-durable-agent-wf',
      inputSchema: z.object({ prompt: z.string() }),
      outputSchema: z.any(),
    })
      .then(createEventedStep(durableAgent))
      .commit();
    const mastra = bindEvented(wf, { agents: { 'ev-durable-agent': durableAgent } });

    const { seen, endResult } = await driveEvented(mastra, 'ev-durable-agent-wf', 'run-durable-agent', {
      prompt: 'say hi',
    });

    expect(seen).toContain('workflow.step.run');
    expect(seen).toContain('workflow.end');
    expect(endResult?.output).toEqual({ text: 'durable response' });
    expect(cleanup).toHaveBeenCalledOnce();
  });

  it('executes a .tool() step through the generic workflow.step.run event', async () => {
    const wf = createWorkflow({ id: 'ev-tool', inputSchema: z.object({ value: z.number() }), outputSchema: z.any() })
      .tool(doubleTool)
      .commit();
    const mastra = bindEvented(wf);

    const { seen, endResult } = await driveEvented(mastra, 'ev-tool', 'run-tool', { value: 5 });

    expect(seen).toContain('workflow.step.run');
    expect(seen).toContain('workflow.end');
    expect(endResult?.output).toEqual({ doubled: 10 });
  });

  it('executes a declarative tool child inside .parallel() through generic run events', async () => {
    const passthrough = createStep({
      id: 'ev-par-passthrough',
      inputSchema: z.object({ value: z.number() }),
      outputSchema: z.object({ value: z.number() }),
      execute: async ({ inputData }) => ({ value: inputData.value }),
    });
    // createStep(doubleTool) becomes a declarative `tool` child once it lands in the graph.
    const wf = createWorkflow({ id: 'ev-par', inputSchema: z.object({ value: z.number() }), outputSchema: z.any() })
      .parallel([createStep(doubleTool), passthrough])
      .commit();
    const mastra = bindEvented(wf);

    const { seen, endResult } = await driveEvented(mastra, 'ev-par', 'run-par', { value: 4 });

    expect(seen).toContain('workflow.step.run');
    expect(seen).toContain('workflow.end');
    expect(endResult?.output?.[doubleTool.id]).toEqual({ doubled: 8 });
    expect(endResult?.output?.['ev-par-passthrough']).toEqual({ value: 4 });
  });
});
