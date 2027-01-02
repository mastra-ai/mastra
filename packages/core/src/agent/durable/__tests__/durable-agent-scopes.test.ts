import type { LanguageModelV2 } from '@ai-sdk/provider-v5';
import { MockLanguageModelV2, convertArrayToReadableStream } from '@internal/ai-sdk-v5/test';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { EventEmitterPubSub } from '../../../events/event-emitter';
import { Knowledge } from '../../../knowledge';
import { knowledgeMemoryScopes } from '../../../knowledge/declarations';
import { Mastra } from '../../../mastra';
import { MockMemory } from '../../../memory/mock';
import type { Processor } from '../../../processors';
import { MASTRA_SCOPES_KEY, MASTRA_THREAD_ID_KEY, RequestContext } from '../../../request-context';
import { MastraServerBase } from '../../../server/base';
import { InMemoryStore } from '../../../storage';
import { MockStore } from '../../../storage/mock';
import { createTool } from '../../../tools';
import { Agent } from '../../agent';
import { getRunAgentScopes, resolveAgentScopes } from '../../scopes';
import { DurableStepIds } from '../constants';
import { createDurableAgent } from '../create-durable-agent';
import { createEventedAgent } from '../create-evented-agent';
import { prepareForDurableExecution } from '../preparation';
import { globalRunRegistry } from '../run-registry';
import { restoreRequestContext } from '../utils/resolve-runtime';

const usage = { inputTokens: 1, outputTokens: 1, totalTokens: 2 };

/** A server released before agent scopes: it does not set `reservesAgentScopes`. */
class OutdatedServer extends MastraServerBase {}

function textModel() {
  return new MockLanguageModelV2({
    doStream: async () => ({
      rawCall: { rawPrompt: null, rawSettings: {} },
      warnings: [],
      stream: convertArrayToReadableStream([
        { type: 'stream-start', warnings: [] },
        { type: 'text-start', id: 'text-1' },
        { type: 'text-delta', id: 'text-1', delta: 'ok' },
        { type: 'text-end', id: 'text-1' },
        { type: 'finish', finishReason: 'stop', usage },
      ]),
    }),
  });
}

describe.each([
  ['durable', createDurableAgent],
  ['evented', createEventedAgent],
] as const)('%s agent scopes', (kind, createAgent) => {
  let pubsub: EventEmitterPubSub;

  beforeEach(() => {
    pubsub = new EventEmitterPubSub();
  });

  afterEach(async () => {
    globalRunRegistry.clear();
    await pubsub.close();
  });

  function build(config: Partial<ConstructorParameters<typeof Agent>[0]> = {}) {
    const seen: unknown[] = [];
    const recorder: Processor = {
      id: 'scope-recorder',
      processInput: async ({ messages, requestContext }) => {
        seen.push(requestContext?.get(MASTRA_SCOPES_KEY));
        return messages;
      },
    };
    const memory = new MockMemory({ storage: new InMemoryStore() });
    const baseAgent = new Agent({
      id: `scoped-${kind}`,
      name: `Scoped ${kind}`,
      instructions: 'Test',
      model: textModel() as LanguageModelV2,
      memory,
      inputProcessors: [recorder],
      ...config,
    } as ConstructorParameters<typeof Agent>[0]);
    return { agent: createAgent({ agent: baseAgent, pubsub }), memory, seen };
  }

  it('prepare resolves memory identity from scopes and snapshots only non-identity scopes', async () => {
    const { agent } = build();
    const requestContext = new RequestContext();
    const result = await agent.prepare('hello', {
      requestContext,
      scopes: ['org:acme', 'resource:u1', 'thread:t1'],
    });
    expect(result.threadId).toBe('t1');
    expect(result.resourceId).toBe('u1');
    expect(result.workflowInput.requestContextEntries?.[MASTRA_SCOPES_KEY]).toEqual(['org:acme']);
    expect(requestContext.has(MASTRA_SCOPES_KEY)).toBe(false);
  });

  it('prepare without scopes keeps reading memory options only', async () => {
    const { agent } = build();
    const requestContext = new RequestContext([[MASTRA_THREAD_ID_KEY, 'middleware-thread']]);
    const result = await agent.prepare('hello', { requestContext });
    expect(result.threadId).toBeUndefined();
    // The request-context snapshot keeps the verified copy; the separate grant is authoritative.
    expect(result.workflowInput.state.scopeGrant).toEqual({ version: 1, scopes: [] });
    expect(result.workflowInput.requestContextEntries?.[MASTRA_SCOPES_KEY]).toEqual([]);
  });

  it('stream applies the Agent resolver and reserved key scopes', async () => {
    const { agent, memory, seen } = build({ scopes: ['team:core'] });
    const requestContext = new RequestContext([[MASTRA_SCOPES_KEY, ['org:acme', 'resource:u1', 'thread:t1']]]);
    const { output, cleanup } = await agent.stream('hello', { requestContext });
    await output.consumeStream();
    cleanup();
    expect(seen).toEqual([['org:acme', 'team:core']]);
    expect((await memory.getThreadById({ threadId: 't1' }))?.resourceId).toBe('u1');
  });

  it('stream holds the Knowledge scopes the host stored on the thread', async () => {
    const storage = new InMemoryStore();
    const knowledge = new Knowledge({
      storage,
      scopes: { ...knowledgeMemoryScopes(), 'kb:$kbId': {}, 'org:$orgId': { access: [] } },
    });
    const { agent, memory, seen } = build({ scopes: ['org:acme'], knowledge });
    await memory.createThread({
      threadId: 't1',
      resourceId: 'u1',
      metadata: { mastra__knowledgeScopes: ['kb:docs', 'nope:x', 'resource:u9'] },
    });
    const { output, cleanup } = await agent.stream('hello', { memory: { resource: 'u1', thread: 't1' } });
    await output.consumeStream();
    cleanup();
    expect(seen).toEqual([['kb:docs', 'org:acme']]);
  });

  it('stream refuses caller scopes behind an outdated server but keeps the Agent scopes', async () => {
    const { agent, seen } = build({ scopes: ['team:core'] });
    const mastra = new Mastra({ logger: false, storage: new MockStore(), agents: { scopedAgent: agent } });
    mastra.setMastraServer(new OutdatedServer({ app: {} }));
    await expect(agent.stream('hello', { scopes: ['org:victim'] })).rejects.toMatchObject({
      id: 'AGENT_SCOPES_SERVER_OUTDATED',
    });
    const requestContext = new RequestContext([[MASTRA_SCOPES_KEY, ['org:victim']]]);
    await expect(agent.stream('hello', { requestContext })).rejects.toMatchObject({
      id: 'AGENT_SCOPES_SERVER_OUTDATED',
    });
    const { output, cleanup } = await agent.stream('hello');
    await output.consumeStream();
    cleanup();
    expect(seen).toEqual([['team:core']]);
  });

  it('stream throws a 400 conflict when scopes and memory disagree', async () => {
    const { agent } = build();
    await expect(
      agent.stream('hello', { scopes: ['thread:a'], memory: { thread: 'b', resource: 'u1' } }),
    ).rejects.toMatchObject({ id: 'AGENT_SCOPES_CONFLICT', details: { status: 400 } });
  });

  /** An agent whose first model call asks for an approved tool. A resumed process skips that call. */
  function approvalAgent(
    config: Partial<ConstructorParameters<typeof Agent>[0]> = {},
    resumedProcess = false,
    suspendInTool = false,
  ) {
    let calls = resumedProcess ? 1 : 0;
    const model = new MockLanguageModelV2({
      doStream: async () => {
        calls++;
        const parts =
          calls === 1
            ? [
                { type: 'tool-call', toolCallId: 'call-1', toolName: 'approve', input: '{}' },
                { type: 'finish', finishReason: 'tool-calls', usage },
              ]
            : [
                { type: 'text-start', id: 'text-1' },
                { type: 'text-delta', id: 'text-1', delta: 'done' },
                { type: 'text-end', id: 'text-1' },
                { type: 'finish', finishReason: 'stop', usage },
              ];
        return {
          rawCall: { rawPrompt: null, rawSettings: {} },
          warnings: [],
          stream: convertArrayToReadableStream([{ type: 'stream-start', warnings: [] }, ...parts] as any),
        };
      },
    });
    const toolSeen: unknown[] = [];
    const approve = createTool({
      id: 'approve',
      description: 'needs approval',
      inputSchema: z.object({}),
      requireApproval: !suspendInTool,
      resumeSchema: z.object({ approved: z.boolean() }),
      suspendSchema: z.object({ question: z.string() }),
      execute: async (_input, context) => {
        toolSeen.push(context.requestContext?.get(MASTRA_SCOPES_KEY));
        if (suspendInTool && !context.agent?.resumeData) {
          context.requestContext?.delete(MASTRA_SCOPES_KEY);
          await context.agent?.suspend?.({ question: 'Continue?' });
        }
        return { ok: true };
      },
    });
    const { agent } = build({ model: model as LanguageModelV2, tools: { approve }, ...config });
    return { agent, toolSeen };
  }

  async function suspendForApproval(
    scopes: string[],
    config: Partial<ConstructorParameters<typeof Agent>[0]> = {},
    storage = new MockStore(),
  ) {
    const { agent, toolSeen } = approvalAgent(config);
    new Mastra({ logger: false, storage, agents: { scopedAgent: agent } });
    let suspended: unknown;
    const initial = await agent.stream('go', { scopes, onSuspended: data => (suspended = data) });
    await vi.waitFor(() => expect(suspended).toBeDefined());
    return { agent, initial, toolSeen };
  }

  it.each(['warm', 'fresh process'] as const)('keeps scopes cleared by a suspending tool on %s resume', async mode => {
    const storage = new MockStore();
    const nextModelScopes: unknown[] = [];
    const observeStep = ({ requestContext }: Parameters<NonNullable<Processor['processInputStep']>>[0]) => {
      nextModelScopes.push(requestContext?.get(MASTRA_SCOPES_KEY));
    };
    const config = { inputProcessors: [{ id: 'observe-resumed-model', processInputStep: observeStep }] };
    const initialAgent = approvalAgent(config, false, true);
    new Mastra({ logger: false, storage, agents: { scopedAgent: initialAgent.agent } });
    let suspended: unknown;
    const initial = await initialAgent.agent.stream('go', {
      scopes: ['org:a'],
      onSuspended: data => (suspended = data),
    });
    await vi.waitFor(() => expect(suspended).toBeDefined());
    expect(initialAgent.toolSeen).toEqual([['org:a']]);

    nextModelScopes.length = 0;
    let target = initialAgent;
    if (mode === 'fresh process') {
      initial.cleanup();
      globalRunRegistry.clear();
      target = approvalAgent(config, true, true);
      new Mastra({ logger: false, storage, agents: { scopedAgent: target.agent } });
    }
    let finished = false;
    const resumed = await target.agent.resume(
      initial.runId,
      { approved: true },
      {
        onFinish: () => {
          finished = true;
        },
      },
    );
    await vi.waitFor(() => expect(finished).toBe(true));
    expect(target.toolSeen.at(-1)).toBeUndefined();
    expect(target.toolSeen).toHaveLength(mode === 'warm' ? 2 : 1);
    expect(nextModelScopes).toEqual([undefined]);
    resumed.cleanup();
    initial.cleanup();
  });

  it.each([
    ['holds', false, ['org:a']],
    ['was narrowed to', true, []],
  ] as const)(
    'reports a parked run aborted on a fresh process with the scopes it %s',
    async (_label, suspendInTool, expected) => {
      const storage = new MockStore();
      const initialAgent = approvalAgent({}, false, suspendInTool);
      new Mastra({ logger: false, storage, agents: { scopedAgent: initialAgent.agent } });
      let suspended: unknown;
      const initial = await initialAgent.agent.stream('go', {
        scopes: ['org:a'],
        onSuspended: data => (suspended = data),
      });
      await vi.waitFor(() => expect(suspended).toBeDefined());
      initial.cleanup();
      globalRunRegistry.clear();

      const reported: string[][] = [];
      const target = approvalAgent(
        { runHooks: { onAbort: ({ requestContext }) => void reported.push(getRunAgentScopes(requestContext)) } },
        true,
        suspendInTool,
      );
      new Mastra({ logger: false, storage, agents: { scopedAgent: target.agent } });
      // The server's abort route: this process never held the run, so the abort cancels it in storage.
      await expect(target.agent.__abortRunAcknowledged(initial.runId)).resolves.toBe(true);
      await vi.waitFor(() => expect(reported).toHaveLength(1));
      expect(reported).toEqual([expected]);
    },
  );

  it('reports a parked run aborted where it started with the scopes a later checkpoint narrowed it to', async () => {
    const storage = new MockStore();
    const reported: string[][] = [];
    const { agent } = approvalAgent({
      runHooks: { onAbort: ({ requestContext }) => void reported.push(getRunAgentScopes(requestContext)) },
    });
    new Mastra({ logger: false, storage, agents: { scopedAgent: agent } });
    let suspended: unknown;
    const initial = await agent.stream('go', { scopes: ['org:a'], onSuspended: data => (suspended = data) });
    await vi.waitFor(() => expect(suspended).toBeDefined());

    // Another worker resumed the run and parked it again without the scope, while this process still holds the
    // context the run started with.
    const store = (await storage.getStore('workflows'))!;
    const { runs } = await store.listWorkflowRuns({ workflowName: DurableStepIds.AGENTIC_EXECUTION });
    expect(runs).toHaveLength(1);
    const snapshot = await store.loadWorkflowSnapshot({
      workflowName: DurableStepIds.AGENTIC_EXECUTION,
      runId: runs[0]!.runId,
    });
    const toolCall = snapshot!.context[DurableStepIds.TOOL_CALL] as { suspendPayload?: Record<string, any> };
    for (const payload of [
      toolCall.suspendPayload,
      ...(toolCall.suspendPayload?.__workflow_meta?.foreachOutput ?? []).map(
        (call: { suspendPayload?: unknown }) => call.suspendPayload,
      ),
    ]) {
      if (payload?.scopeGrant) payload.scopeGrant = { version: 1, scopes: [] };
    }
    await store.persistWorkflowSnapshot({
      workflowName: DurableStepIds.AGENTIC_EXECUTION,
      runId: runs[0]!.runId,
      snapshot: snapshot!,
    });

    await expect(agent.__abortRunAcknowledged(initial.runId)).resolves.toBe(true);
    await vi.waitFor(() => expect(reported).toHaveLength(1));
    expect(reported).toEqual([[]]);
  });

  it('resume keeps the suspended run scopes and accepts a subset from middleware', async () => {
    const { agent, initial, toolSeen } = await suspendForApproval(['org:a', 'resource:u1', 'thread:t1', 'team:core']);
    let finished = false;
    const resumed = await agent.resume(
      initial.runId,
      { approved: true },
      {
        requestContext: new RequestContext([[MASTRA_SCOPES_KEY, ['org:a']]]),
        onFinish: () => {
          finished = true;
        },
      },
    );
    await vi.waitFor(() => expect(finished).toBe(true));
    expect(toolSeen).toEqual([['org:a', 'team:core']]);
    resumed.cleanup();
    initial.cleanup();
  });

  it('resume rejects a scope the suspended run did not hold', async () => {
    const { agent, initial } = await suspendForApproval(['org:a', 'resource:u1', 'thread:t1']);
    await expect(
      agent.resume(
        initial.runId,
        { approved: true },
        { requestContext: new RequestContext([[MASTRA_SCOPES_KEY, ['org:b']]]) },
      ),
    ).rejects.toMatchObject({ id: 'AGENT_SCOPES_CONFLICT' });
    initial.cleanup();
  });

  it('resume keeps the thread Knowledge scopes it suspended with after the stored scopes change', async () => {
    const storage = new InMemoryStore();
    const knowledge = new Knowledge({
      storage,
      scopes: { ...knowledgeMemoryScopes(), 'kb:$kbId': {}, 'org:$orgId': { access: [] } },
    });
    const memory = new MockMemory({ storage });
    await memory.createThread({
      threadId: 't1',
      resourceId: 'u1',
      metadata: { mastra__knowledgeScopes: ['kb:docs'] },
    });
    const { agent, toolSeen } = approvalAgent({ knowledge, memory });
    new Mastra({ logger: false, storage: new MockStore(), agents: { scopedAgent: agent } });
    let suspended: unknown;
    const initial = await agent.stream('go', {
      scopes: ['org:a'],
      memory: { resource: 'u1', thread: 't1' },
      onSuspended: data => (suspended = data),
    });
    await vi.waitFor(() => expect(suspended).toBeDefined());

    await memory.updateThreadMetadata({
      threadId: 't1',
      resourceId: 'u1',
      update: () => ({ mastra__knowledgeScopes: ['kb:secret'] }),
    });
    let finished = false;
    const resumed = await agent.resume(
      initial.runId,
      { approved: true },
      {
        memory: { resource: 'u1', thread: 't1' },
        onFinish: () => {
          finished = true;
        },
      },
    );
    await vi.waitFor(() => expect(finished).toBe(true));
    expect(toolSeen).toEqual([['org:a', 'kb:docs']]);
    resumed.cleanup();
    initial.cleanup();
  });

  it('prepare without options applies Agent and default scopes', async () => {
    const { agent } = build({ scopes: ['resource:u1'], defaultOptions: { scopes: ['thread:t1', 'team:core'] } });
    const preparation = await agent.prepare('hi');
    expect(preparation.threadId).toBe('t1');
    expect(preparation.resourceId).toBe('u1');
    expect(preparation.workflowInput.requestContextEntries?.[MASTRA_SCOPES_KEY]).toEqual(['team:core']);
  });

  it('resume never writes the suspended run scopes onto the caller context', async () => {
    const { agent, initial, toolSeen } = await suspendForApproval(['org:a', 'resource:u1', 'thread:t1']);
    const callerContext = new RequestContext();
    let finished = false;
    const resumed = await agent.resume(
      initial.runId,
      { approved: true },
      {
        requestContext: callerContext,
        onFinish: () => {
          finished = true;
        },
      },
    );
    await vi.waitFor(() => expect(finished).toBe(true));
    expect(toolSeen).toEqual([['org:a']]);
    expect(callerContext.has(MASTRA_SCOPES_KEY)).toBe(false);
    resumed.cleanup();
    initial.cleanup();
  });

  it('resumes a run that started without scopes after the Agent gains a scopes resolver', async () => {
    let configured: string[] = [];
    let resolverCalls = 0;
    const { agent, initial, toolSeen } = await suspendForApproval([], {
      scopes: () => {
        resolverCalls++;
        return configured;
      },
    });
    configured = ['org:local'];
    const callsBeforeResume = resolverCalls;
    let finished = false;
    const resumed = await agent.resume(
      initial.runId,
      { approved: true },
      {
        onFinish: () => {
          finished = true;
        },
      },
    );
    await vi.waitFor(() => expect(finished).toBe(true));
    expect(toolSeen).toEqual([undefined]);
    expect(resolverCalls).toBe(callsBeforeResume);
    resumed.cleanup();
    initial.cleanup();
  });

  it('resume rejects scopes added to a run that started without any', async () => {
    const { agent, initial } = await suspendForApproval([]);
    await expect(
      agent.resume(
        initial.runId,
        { approved: true },
        { requestContext: new RequestContext([[MASTRA_SCOPES_KEY, ['org:x']]]) },
      ),
    ).rejects.toMatchObject({ id: 'AGENT_SCOPES_CONFLICT' });
    initial.cleanup();
  });

  /** Suspends a run, drops process-local state, and resumes it from storage with a new agent instance. */
  async function resumeOnFreshProcess(
    scopes: string[],
    {
      first = {},
      second = {},
      outdatedServer = false,
      legacySnapshot = false,
      requestContext,
    }: {
      first?: Partial<ConstructorParameters<typeof Agent>[0]>;
      second?: Partial<ConstructorParameters<typeof Agent>[0]>;
      outdatedServer?: boolean;
      legacySnapshot?: boolean;
      requestContext?: RequestContext;
    } = {},
  ) {
    const storage = new MockStore();
    const memory = new MockMemory({ storage: new InMemoryStore() });
    const { initial } = await suspendForApproval(scopes, { ...first, memory }, storage);
    let sawSavedScopes = false;
    if (legacySnapshot) {
      const workflows = (await storage.getStore('workflows'))!;
      const getRun = workflows.getWorkflowRunById.bind(workflows);
      const load = workflows.loadWorkflowSnapshot.bind(workflows);
      // V2 loads step results and state independently of the assembled snapshot.
      const loadRun = workflows.loadWorkflowRun.bind(workflows);
      const loadSteps = workflows.loadWorkflowRunSteps.bind(workflows);
      const loadStep = workflows.loadWorkflowRunStep.bind(workflows);
      const loadState = workflows.loadWorkflowRunState.bind(workflows);
      const legacy = <T>(snapshot: T): T =>
        snapshot == null
          ? snapshot
          : JSON.parse(
              JSON.stringify(snapshot, (key, value) => {
                if (key === MASTRA_SCOPES_KEY && Array.isArray(value) && value.includes('org:a')) sawSavedScopes = true;
                return key === 'scopeGrant' ? undefined : value;
              }),
            );
      workflows.loadWorkflowRun = async input => legacy(await loadRun(input));
      workflows.loadWorkflowRunSteps = async input => legacy(await loadSteps(input));
      workflows.loadWorkflowRunStep = async input => legacy(await loadStep(input));
      workflows.loadWorkflowRunState = async input => legacy(await loadState(input));
      workflows.getWorkflowRunById = async input => {
        const run = await getRun(input);
        if (!run?.snapshot) return run;
        const snapshot = typeof run.snapshot === 'string' ? JSON.parse(run.snapshot) : run.snapshot;
        return { ...run, snapshot: legacy(snapshot) };
      };
      workflows.loadWorkflowSnapshot = async input => {
        const snapshot = await load(input);
        return snapshot && legacy(snapshot);
      };
    }
    initial.cleanup();
    globalRunRegistry.clear();

    const { agent, toolSeen } = approvalAgent({ ...second, memory }, true);
    const mastra = new Mastra({ logger: false, storage, agents: { scopedAgent: agent } });
    if (outdatedServer) mastra.setMastraServer(new OutdatedServer({ app: {} }));
    let finished = false;
    const resumed = await agent.resume(
      initial.runId,
      { approved: true },
      {
        requestContext,
        onFinish: () => {
          finished = true;
        },
      },
    );
    await vi.waitFor(() => expect(finished).toBe(true));
    resumed.cleanup();
    if (legacySnapshot) expect(sawSavedScopes).toBe(true);
    return toolSeen;
  }

  it('resume on a fresh process keeps the persisted scopes', async () => {
    expect(await resumeOnFreshProcess(['org:a', 'resource:u1', 'thread:t1', 'team:core'])).toEqual([
      ['org:a', 'team:core'],
    ]);
  });

  it('resume on a fresh process keeps a grant cleared before approval empty', async () => {
    expect(
      await resumeOnFreshProcess(['org:a'], {
        first: {
          inputProcessors: [
            {
              id: 'clear-scope',
              processInputStep: async ({ requestContext }) => {
                requestContext?.delete(MASTRA_SCOPES_KEY);
              },
            },
          ],
        },
      }),
    ).toEqual([undefined]);
  });

  it('resume on a fresh process does not restore a legacy scope entry without a grant', async () => {
    expect(await resumeOnFreshProcess(['org:a'], { legacySnapshot: true })).toEqual([undefined]);
  });

  it('resume on a fresh process keeps the persisted scopes when the caller passes its own context', async () => {
    const requestContext = new RequestContext();
    expect(await resumeOnFreshProcess(['org:a', 'resource:u1', 'thread:t1'], { requestContext })).toEqual([['org:a']]);
    expect(requestContext.has(MASTRA_SCOPES_KEY)).toBe(false);
  });

  it('resume on a fresh process does not consult a changed Agent resolver', async () => {
    const toolSeen = await resumeOnFreshProcess(['resource:u1', 'thread:t1'], {
      first: { scopes: ['org:a'] },
      second: { scopes: ['org:b'] },
    });
    expect(toolSeen).toEqual([['org:a']]);
  });

  it('resume on a fresh process behind an outdated server keeps the Agent scopes the run started with', async () => {
    const toolSeen = await resumeOnFreshProcess(['resource:u1', 'thread:t1'], {
      first: { scopes: ['org:a'] },
      second: { scopes: ['org:a'] },
      outdatedServer: true,
    });
    expect(toolSeen).toEqual([['org:a']]);
  });
});

describe('restoreRequestContext', () => {
  const outdated = { getMastraServer: () => new OutdatedServer({ app: {} }) };

  it('restores persisted run scopes as Core-written, unlike a context built from the same JSON', () => {
    const entries = JSON.parse(JSON.stringify({ [MASTRA_SCOPES_KEY]: ['org:a'] })) as Record<string, unknown>;
    const restored = restoreRequestContext(entries, undefined, undefined, { version: 1, scopes: ['org:a'] });
    expect(restored.get(MASTRA_SCOPES_KEY)).toEqual(['org:a']);
    expect(() => resolveAgentScopes({ requestContext: restored, mastra: outdated })).not.toThrow();
    expect(() =>
      resolveAgentScopes({ requestContext: new RequestContext(Object.entries(entries)), mastra: outdated }),
    ).toThrow(expect.objectContaining({ id: 'AGENT_SCOPES_SERVER_OUTDATED' }));
  });
});

describe('prepareForDurableExecution scopes', () => {
  function baseAgent(config: Partial<ConstructorParameters<typeof Agent>[0]> = {}) {
    return new Agent({
      id: 'prep-agent',
      name: 'Prep Agent',
      instructions: 'Test',
      model: textModel() as LanguageModelV2,
      memory: new MockMemory({ storage: new InMemoryStore() }),
      ...config,
    } as ConstructorParameters<typeof Agent>[0]);
  }

  it('resolves scopes for callers that did not, such as the Inngest agent', async () => {
    const callerContext = new RequestContext([[MASTRA_SCOPES_KEY, ['org:acme']]]);
    const preparation = await prepareForDurableExecution({
      agent: baseAgent({ scopes: ['team:core'] }),
      messages: 'hi',
      options: { scopes: ['resource:u1', 'thread:t1'] },
      optionsAreResolved: true,
      requestContext: callerContext,
    });
    expect(preparation.threadId).toBe('t1');
    expect(preparation.resourceId).toBe('u1');
    expect(preparation.workflowInput.requestContextEntries?.[MASTRA_SCOPES_KEY]).toEqual(['org:acme', 'team:core']);
    expect(callerContext.get(MASTRA_SCOPES_KEY)).toEqual(['org:acme']);
  });

  it('holds the Knowledge scopes the host stored on the thread for callers that did not resolve scopes', async () => {
    const memory = new MockMemory({ storage: new InMemoryStore() });
    await memory.createThread({ threadId: 't1', resourceId: 'u1', metadata: { mastra__knowledgeScopes: ['kb:docs'] } });
    const knowledge = new Knowledge({
      storage: new InMemoryStore(),
      scopes: { ...knowledgeMemoryScopes(), 'kb:$kbId': {}, 'org:$orgId': { access: [] } },
    });
    const preparation = await prepareForDurableExecution({
      agent: baseAgent({ scopes: ['org:acme'], memory, knowledge }),
      messages: 'hi',
      options: { memory: { resource: 'u1', thread: 't1' } },
      optionsAreResolved: true,
      requestContext: new RequestContext(),
    });
    expect(preparation.workflowInput.requestContextEntries?.[MASTRA_SCOPES_KEY]).toEqual(['kb:docs', 'org:acme']);
  });

  it('refuses caller scopes behind an outdated server', async () => {
    const mastra = new Mastra({ logger: false });
    mastra.setMastraServer(new OutdatedServer({ app: {} }));
    await expect(
      prepareForDurableExecution({
        agent: baseAgent(),
        messages: 'hi',
        options: { scopes: ['org:victim'] },
        optionsAreResolved: true,
        mastra,
      }),
    ).rejects.toMatchObject({ id: 'AGENT_SCOPES_SERVER_OUTDATED' });
  });

  it('does not treat Agent default scopes merged into the options as caller scopes', async () => {
    const mastra = new Mastra({ logger: false });
    mastra.setMastraServer(new OutdatedServer({ app: {} }));
    const preparation = await prepareForDurableExecution({
      agent: baseAgent({ defaultOptions: { scopes: ['team:core'] } }),
      messages: 'hi',
      // As the Inngest agent passes them: the call options with the Agent defaults merged in.
      options: { scopes: ['team:core'] },
      optionsAreResolved: true,
      callScopes: undefined,
      mastra,
    });
    expect(preparation.workflowInput.requestContextEntries?.[MASTRA_SCOPES_KEY]).toEqual(['team:core']);
  });

  it('throws on conflicting identity and leaves options unchanged without scopes', async () => {
    await expect(
      prepareForDurableExecution({
        agent: baseAgent(),
        messages: 'hi',
        options: { scopes: ['thread:a'], memory: { thread: 'b', resource: 'u1' } },
        optionsAreResolved: true,
      }),
    ).rejects.toMatchObject({ id: 'AGENT_SCOPES_CONFLICT' });

    const requestContext = new RequestContext([[MASTRA_THREAD_ID_KEY, 'ignored']]);
    const preparation = await prepareForDurableExecution({
      agent: baseAgent(),
      messages: 'hi',
      options: { memory: { thread: 't2', resource: 'u2' } },
      optionsAreResolved: true,
      requestContext,
    });
    expect(preparation.threadId).toBe('t2');
    expect(preparation.workflowInput.requestContextEntries?.[MASTRA_SCOPES_KEY]).toEqual([]);
  });
});
