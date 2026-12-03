/**
 * Pins the `agent.stream.<runId>` events a run publishes, from a plain Agent
 * and from DurableAgent on the default and evented engines, through a real provider pointed at
 * AIMock. Resumable-stream readers (observe, reconnect, server routes) depend
 * on this sequence, so moving the stream layer must not change it.
 */
import { stepCountIs } from '@internal/ai-sdk-v5';
import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod/v4';
import { EventEmitterPubSub } from '../../../events/event-emitter';
import type { Event } from '../../../events/types';
import { runLoopScenario, useLoopScenarioAimock } from '../../../loop/test-utils/aimock/aimock-scenario';
import type { RunLoopScenarioOptions } from '../../../loop/test-utils/aimock/types';
import { MockMemory } from '../../../memory/mock';
import { createTool } from '../../../tools';
import { AGENT_STREAM_TOPIC, AgentStreamEventTypes } from '../constants';

type Published = Omit<Event, 'id' | 'createdAt'>;

class RecordingPubSub extends EventEmitterPubSub {
  readonly published = new Map<string, Published[]>();
  /** Called with each run stream event as it is published, so a test can wait for one. */
  onPublish?: (event: Published) => void;

  override async publish(topic: string, event: Published, options?: { localOnly?: boolean }): Promise<void> {
    if (topic.startsWith('agent.stream.')) {
      const events = this.published.get(topic) ?? [];
      events.push(event);
      this.published.set(topic, events);
      this.onPublish?.(event);
    }
    return super.publish(topic, event, options);
  }
}

const TERMINAL = new Set<string>([
  AgentStreamEventTypes.FINISH,
  AgentStreamEventTypes.ERROR,
  AgentStreamEventTypes.ABORT,
  AgentStreamEventTypes.SUSPENDED,
]);

const PROCESSED = ' (processed)';

/** One label per event, with consecutive repeats (e.g. text deltas) collapsed. */
function describeEvents(events: Published[]): string[] {
  const labels = events.map(event => {
    const data = event.data as any;
    switch (event.type) {
      case AgentStreamEventTypes.CHUNK:
        return `chunk:${data?.type}${event.outputProcessed ? PROCESSED : ''}`;
      case AgentStreamEventTypes.STEP_START:
        return `${event.type}${event.outputProcessed ? PROCESSED : ''}`;
      case AgentStreamEventTypes.SUSPENDED:
        return `suspended:${data?.type}:${data?.toolName}`;
      case AgentStreamEventTypes.ERROR:
        return `error:${data?.error?.name}`;
      case AgentStreamEventTypes.STEP_FINISH:
        return `${event.type}:${data?.stepResult?.reason}`;
      case AgentStreamEventTypes.FINISH:
        return `${event.type}:${data?.stepResult?.reason}${data?.stopCause ? `:${data.stopCause}` : ''}`;
      default:
        return event.type;
    }
  });
  return labels.filter((label, i) => label !== labels[i - 1]);
}

type Engine = 'plain' | 'durable' | 'evented';

type Scenario = Pick<RunLoopScenarioOptions, 'prompt' | 'fixtures' | 'requireToolApproval' | 'maxSteps'> & {
  tools?: (abort: AbortController) => RunLoopScenarioOptions['tools'];
};

async function recordRun(getMock: () => any, engine: Engine, scenario: Scenario) {
  getMock().clearFixtures();
  getMock().resetMatchCounts();
  const pubsub = new RecordingPubSub();
  const abort = new AbortController();
  const { output } = await runLoopScenario({
    engine,
    llm: getMock(),
    pubsub,
    prompt: scenario.prompt,
    fixtures: scenario.fixtures,
    tools: scenario.tools?.(abort),
    abortSignal: abort.signal,
    errorProcessors: [],
    ...(scenario.maxSteps !== undefined ? { maxSteps: scenario.maxSteps } : { stopWhen: stepCountIs(5) }),
    ...(scenario.requireToolApproval !== undefined ? { requireToolApproval: scenario.requireToolApproval } : {}),
  });

  const topic = AGENT_STREAM_TOPIC(output.runId);
  await vi.waitFor(() => expect((pubsub.published.get(topic) ?? []).some(e => TERMINAL.has(e.type))).toBe(true));
  await pubsub.flush();
  const events = pubsub.published.get(topic)!;

  // Envelope invariants every reader relies on.
  for (const event of events) {
    expect(event.runId).toBe(output.runId);
    if (event.type === AgentStreamEventTypes.CHUNK) expect(typeof event.producedAt).toBe('number');
    if (event.type === AgentStreamEventTypes.FINISH) {
      expect((event.data as any).output).toBeDefined();
      expect((event.data as any).stepResult).toBeDefined();
    }
  }
  // Only this run's stream topic is published to.
  expect([...pubsub.published.keys()]).toEqual([topic]);

  pubsub.close();
  return describeEvents(events);
}

async function recordBothEngines(getMock: () => any, scenario: Scenario) {
  const durable = await recordRun(getMock, 'durable', scenario);
  const evented = await recordRun(getMock, 'evented', scenario);
  expect(evented).toEqual(durable);
  // The default loop reports iterations through `onIterationComplete` only and
  // doesn't need the durable replay boundary; all other published events match.
  const plain = await recordRun(getMock, 'plain', scenario);
  // Durable steps mark the chunks they publish final, so readers do not run the output processors
  // again. The plain engine publishes from its single process, past the processors, and marks nothing.
  const unmarked = (labels: string[]) => labels.map(label => label.replace(PROCESSED, ''));
  expect(unmarked(plain)).toEqual(
    unmarked(durable).filter(
      label => label !== AgentStreamEventTypes.ITERATION_COMPLETE && label !== AgentStreamEventTypes.ITERATION_START,
    ),
  );
  return durable;
}

const lookup = () =>
  createTool({
    id: 'lookup',
    description: 'Look something up',
    inputSchema: z.object({ q: z.string() }),
    outputSchema: z.object({ value: z.string() }),
    execute: async () => ({ value: 'FOUND' }),
  });

describe('agent stream events: plain Agent vs default and evented engine parity', () => {
  const getMock = useLoopScenarioAimock();

  it('text response', async () => {
    const events = await recordBothEngines(getMock, {
      prompt: 'Say hello.',
      fixtures: llm => llm.on({ endpoint: 'chat' }, { content: 'Hello there.' }),
    });
    expect(events).toMatchInlineSnapshot(`
      [
        "chunk:start",
        "iteration-start",
        "step-start (processed)",
        "chunk:text-start (processed)",
        "chunk:text-delta (processed)",
        "chunk:text-end (processed)",
        "chunk:step-finish",
        "iteration-complete",
        "finish:stop:model_finished",
      ]
    `);
  });

  it('tool call then text', async () => {
    const events = await recordBothEngines(getMock, {
      prompt: 'Look it up.',
      tools: () => ({ lookup: lookup() }),
      fixtures: llm => {
        llm.on(
          { endpoint: 'chat', hasToolResult: false },
          { toolCalls: [{ id: 'call_1', name: 'lookup', arguments: { q: 'x' } }] },
        );
        llm.on({ endpoint: 'chat', hasToolResult: true }, { content: 'It is FOUND.' });
      },
    });
    expect(events).toMatchInlineSnapshot(`
      [
        "chunk:start",
        "iteration-start",
        "step-start (processed)",
        "chunk:tool-call-input-streaming-start (processed)",
        "chunk:tool-call-delta (processed)",
        "chunk:tool-call-input-streaming-end (processed)",
        "chunk:tool-call (processed)",
        "chunk:tool-result (processed)",
        "chunk:step-finish",
        "iteration-complete",
        "iteration-start",
        "step-start (processed)",
        "chunk:text-start (processed)",
        "chunk:text-delta (processed)",
        "chunk:text-end (processed)",
        "chunk:step-finish",
        "iteration-complete",
        "finish:stop:model_finished",
      ]
    `);
  });

  it('maxSteps exhaustion preserves stopCause across engines', async () => {
    const events = await recordBothEngines(getMock, {
      prompt: 'Look it up.',
      maxSteps: 1,
      tools: () => ({ lookup: lookup() }),
      fixtures: llm =>
        llm.on(
          { endpoint: 'chat', hasToolResult: false },
          { toolCalls: [{ id: 'call_1', name: 'lookup', arguments: { q: 'x' } }] },
        ),
    });
    expect(events).toContain('finish:tool-calls:max_steps');
  });

  it('tool approval suspends the run', async () => {
    const events = await recordBothEngines(getMock, {
      prompt: 'Look it up.',
      requireToolApproval: true,
      tools: () => ({ lookup: lookup() }),
      fixtures: llm =>
        llm.on(
          { endpoint: 'chat', hasToolResult: false },
          { toolCalls: [{ id: 'call_1', name: 'lookup', arguments: { q: 'x' } }] },
        ),
    });
    expect(events).toMatchInlineSnapshot(`
      [
        "chunk:start",
        "iteration-start",
        "step-start (processed)",
        "chunk:tool-call-input-streaming-start (processed)",
        "chunk:tool-call-delta (processed)",
        "chunk:tool-call-input-streaming-end (processed)",
        "chunk:tool-call (processed)",
        "chunk:tool-call-approval (processed)",
        "suspended:approval:lookup",
      ]
    `);
  });

  it('provider error', async () => {
    const events = await recordBothEngines(getMock, {
      prompt: 'Fail please.',
      fixtures: llm =>
        llm.on(
          { endpoint: 'chat' },
          { error: { message: 'model exploded', type: 'invalid_request_error' }, status: 400 },
        ),
    });
    expect(events).toMatchInlineSnapshot(`
      [
        "chunk:start",
        "iteration-start",
        "step-start (processed)",
        "chunk:error (processed)",
        "chunk:step-finish",
        "iteration-complete",
        "finish:error:model_finished",
      ]
    `);
  });

  it('abort during a tool call', async () => {
    const events = await recordBothEngines(getMock, {
      prompt: 'Look it up then continue.',
      tools: abort => ({
        lookup: createTool({
          id: 'lookup',
          description: 'Look something up',
          inputSchema: z.object({ q: z.string() }),
          outputSchema: z.object({ value: z.string() }),
          execute: async () => {
            abort.abort();
            return { value: 'FOUND' };
          },
        }),
      }),
      fixtures: llm => {
        llm.on(
          { endpoint: 'chat', hasToolResult: false },
          { toolCalls: [{ id: 'call_1', name: 'lookup', arguments: { q: 'x' } }] },
        );
        llm.on({ endpoint: 'chat', hasToolResult: true }, { content: 'Should not be reached.' });
      },
    });
    expect(events).toMatchInlineSnapshot(`
      [
        "chunk:start",
        "iteration-start",
        "step-start (processed)",
        "chunk:tool-call-input-streaming-start (processed)",
        "chunk:tool-call-delta (processed)",
        "chunk:tool-call-input-streaming-end (processed)",
        "chunk:tool-call (processed)",
        "chunk:tool-result (processed)",
        "chunk:step-finish",
        "finish:abort",
      ]
    `);
  });
});

// COR-1690 phase 2, step 4: a reader without the run's processors (another process, later a thread
// stream writer) sees what the caller sees only if every chunk is final where it is produced. The
// exceptions are `start`, which the starting process publishes, and `step-finish`, whose processors
// need the state of the process that ran the model step after the tools ran (COR-1401).
describe('durable steps publish every chunk of their run final', () => {
  const getMock = useLoopScenarioAimock();

  it.each([
    { engine: 'durable' as const, processors: true },
    { engine: 'durable' as const, processors: false },
    { engine: 'evented' as const, processors: true },
    { engine: 'evented' as const, processors: false },
  ])('$engine, with an agent output processor: $processors', async ({ engine, processors }) => {
    getMock().clearFixtures();
    getMock().resetMatchCounts();
    const pubsub = new RecordingPubSub();
    // The background tool runs until the background check reports it running, so that check publishes.
    let releaseBackground!: () => void;
    const backgroundChecked = new Promise<void>(resolve => (releaseBackground = resolve));
    pubsub.onPublish = event => {
      if ((event.data as any)?.type === 'background-task-progress') releaseBackground();
    };
    let rejected = false;
    const seen: string[] = [];
    const passThrough = {
      id: 'pass-through',
      processDataParts: true,
      processOutputStream: async ({ part }: { part: any }) => {
        seen.push(part.type);
        return part;
      },
      // Data this hook writes goes out through the tool-call step's processToolResult writer.
      processToolResult: async ({ toolName, writer }: { toolName: string; writer?: any }) => {
        if (toolName === 'lookup') await writer?.custom({ type: 'data-tool-result-note', data: { toolName } });
      },
      // Rejects the first answer once, so the retried attempt starts with a feedback signal.
      processOutputStep: async ({ abort, messageList }: { abort: any; messageList: any }) => {
        if (!rejected) {
          rejected = true;
          abort('Look it up first', { retry: true });
        }
        return messageList;
      },
    };
    // Every case's run gets the same id from the test id generator, and the process keeps a resume's
    // in-flight marker by run and tool call id beyond an evented run's end, so each case uses its own.
    const approveCallId = `call_approve_${engine}_${processors}`;
    const toolCalls = {
      toolCalls: [
        { id: 'call_lookup', name: 'lookup', arguments: { q: 'x' } },
        // A tool the agent does not have: its error is published by the step that never ran it.
        { id: 'call_missing', name: 'missing', arguments: {} },
        { id: approveCallId, name: 'approve', arguments: { q: 'x' } },
        { id: `call_background_${engine}_${processors}`, name: 'slow', arguments: {} },
      ],
    };
    const { output, agent } = await runLoopScenario({
      engine,
      llm: getMock(),
      pubsub,
      prompt: 'Look it up, then answer.',
      errorProcessors: [],
      maxSteps: 5,
      structuredOutput: { schema: z.object({ answer: z.string() }) },
      requireToolApproval: ({ toolName }) => toolName === 'approve',
      ...(processors ? { agentOutputProcessors: [passThrough], maxProcessorRetries: 1 } : {}),
      // The finish publishes the thread title.
      memory: new MockMemory({ options: { generateTitle: { emitEvent: true } } }),
      threadId: `parity-final-${engine}-${processors}`,
      resourceId: 'parity-user',
      backgroundTasks: { enabled: true },
      agentBackgroundTasks: { tools: { slow: true } },
      tools: {
        slow: createTool({
          id: 'slow',
          description: 'Slow work',
          inputSchema: z.object({}),
          background: { enabled: true, timeoutMs: 15_000 },
          execute: async () => {
            await backgroundChecked;
            return { done: true };
          },
        }),
        lookup: createTool({
          id: 'lookup',
          description: 'Look something up',
          inputSchema: z.object({ q: z.string() }),
          outputSchema: z.object({ value: z.string() }),
          execute: async (_input, context) => {
            await context?.writer?.custom({ type: 'data-lookup-progress', data: { done: true } });
            return { value: 'FOUND' };
          },
        }),
        approve: lookup(),
      },
      fixtures: llm => {
        const first = processors ? 1 : 0;
        if (processors) llm.on({ endpoint: 'chat', sequenceIndex: 0 }, { content: '{"answer":"draft"}' });
        llm.on({ endpoint: 'chat', sequenceIndex: first }, toolCalls);
        llm.on({ endpoint: 'chat', sequenceIndex: first + 1 }, { content: '{"answer":"FOUND"}' });
        // The title request, and a turn the background result may start.
        llm.on({ endpoint: 'chat' }, { content: '{"answer":"FOUND"}' });
      },
    });

    const topic = AGENT_STREAM_TOPIC(output.runId);
    const published = () => pubsub.published.get(topic) ?? [];
    await vi.waitFor(() => expect(published().some(e => e.type === AgentStreamEventTypes.SUSPENDED)).toBe(true));
    // SUSPENDED is published before the run finishes parking, and a resume before that is refused.
    const resumed = await vi.waitFor(() =>
      (agent as any).approveToolCall({ runId: output.runId, toolCallId: approveCallId }),
    );
    for await (const _chunk of (resumed.output ?? resumed).fullStream) {
      // drain
    }
    await vi.waitFor(() => expect(published().some(e => e.type === AgentStreamEventTypes.FINISH)).toBe(true));
    await pubsub.flush();

    const chunks = published().filter(
      e => e.type === AgentStreamEventTypes.CHUNK || e.type === AgentStreamEventTypes.STEP_START,
    );
    const types = chunks.map(e => (e.data as any)?.type);
    // The scenario reaches every site group it is meant to cover.
    expect(types).toEqual(
      expect.arrayContaining([
        'tool-error',
        'tool-call-approval',
        'tool-call-resumed',
        'data-lookup-progress',
        'object-result',
        'background-task-progress',
        'data-thread-title',
        ...(processors ? ['data-signal', 'data-tool-result-note'] : []),
      ]),
    );
    // The step that wrote it ran the processor on it, and no reader ran it again.
    if (processors) expect(seen.filter(type => type === 'data-tool-result-note')).toHaveLength(1);
    // Not yet final at the source: what a finished background task reports (the tool-call step's
    // background onChunk publishes its result unmarked). Its in-flight chunks above are covered.
    const finishedBackgroundTask = (e: Published) =>
      ['completed', 'failed'].includes((e.data as any)?.payload?.providerMetadata?.mastra?.backgroundTask?.status);
    const unmarked = chunks
      .filter(e => !e.outputProcessed && !finishedBackgroundTask(e))
      .map(e => (e.data as any)?.type)
      .filter(type => type !== 'start' && type !== 'step-finish');
    expect(unmarked).toEqual([]);
    // Plain enqueues these past the processors, so no reader or producer runs them.
    for (const type of ['tool-call-resumed', 'data-signal']) expect(seen, type).not.toContain(type);
    pubsub.close();
  });

  // A processor's tripwire from a tool result ends the run in the tool-call step, and one from the
  // run's result in the finish, so the run above, which completes, reaches neither.
  it.each([
    { engine: 'durable' as const, hook: 'processToolResult' as const },
    { engine: 'evented' as const, hook: 'processToolResult' as const },
    { engine: 'durable' as const, hook: 'processOutputResult' as const },
    { engine: 'evented' as const, hook: 'processOutputResult' as const },
  ])('$engine, with a tripwire from $hook', async ({ engine, hook }) => {
    getMock().clearFixtures();
    getMock().resetMatchCounts();
    const pubsub = new RecordingPubSub();
    const { output } = await runLoopScenario({
      engine,
      llm: getMock(),
      pubsub,
      prompt: 'Look it up, then answer.',
      errorProcessors: [],
      maxSteps: 3,
      agentOutputProcessors: [{ id: 'blocker', [hook]: async ({ abort }: { abort: any }) => abort('Blocked') }],
      tools: { lookup: lookup() },
      fixtures: llm => {
        llm.on(
          { endpoint: 'chat', sequenceIndex: 0 },
          { toolCalls: [{ id: 'call_lookup', name: 'lookup', arguments: { q: 'x' } }] },
        );
        llm.on({ endpoint: 'chat', sequenceIndex: 1 }, { content: 'Done.' });
      },
    });

    const topic = AGENT_STREAM_TOPIC(output.runId);
    const published = () => pubsub.published.get(topic) ?? [];
    await vi.waitFor(() => expect(published().some(e => TERMINAL.has(e.type))).toBe(true));
    await pubsub.flush();

    const chunks = published().filter(
      e => e.type === AgentStreamEventTypes.CHUNK || e.type === AgentStreamEventTypes.STEP_START,
    );
    expect(chunks.map(e => (e.data as any)?.type)).toContain('tripwire');
    const unmarked = chunks
      .filter(e => !e.outputProcessed)
      .map(e => (e.data as any)?.type)
      .filter(type => type !== 'start' && type !== 'step-finish');
    expect(unmarked).toEqual([]);
    pubsub.close();
  });
});
