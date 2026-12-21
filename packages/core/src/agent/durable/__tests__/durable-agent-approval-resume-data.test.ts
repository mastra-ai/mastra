/**
 * DurableAgent approval resume lifecycle: registry cleanup, abort, and segment ownership
 * across an approval resume. Resume-data forwarding (#24561) is covered on every engine by the
 * `approval-policy` aimock scenario.
 */
import type { LanguageModelV2 } from '@ai-sdk/provider-v5';
import { MockLanguageModelV2, convertArrayToReadableStream } from '@internal/ai-sdk-v5/test';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { z } from 'zod';
import { EventEmitterPubSub } from '../../../events/event-emitter';
import { Knowledge, knowledgeMemoryScopes, knowledgePersonaScopes } from '../../../knowledge';
import { Mastra } from '../../../mastra';
import { MockMemory } from '../../../memory/mock';
import { RequestContext } from '../../../request-context';
import { InMemoryStore } from '../../../storage';
import { MockStore } from '../../../storage/mock';
import { createTool } from '../../../tools';
import { Workflow } from '../../../workflows/workflow';
import { Agent } from '../../agent';
import { createDurableAgent } from '../create-durable-agent';
import { createEventedAgent } from '../create-evented-agent';
import { globalRunRegistry } from '../run-registry';

/** Creates a model that requests one tool call, then completes after the tool resumes. */
function createToolCallThenTextModel(
  tool: { name: string; args: object },
  abortOnResume = false,
  onResumeCall?: (abortSignal?: AbortSignal) => void,
  onPrompt?: (prompt: unknown) => void,
) {
  let callCount = 0;
  return new MockLanguageModelV2({
    doStream: async ({ abortSignal, prompt }) => {
      onPrompt?.(prompt);
      callCount++;
      if (callCount > 1 && abortOnResume) {
        onResumeCall?.(abortSignal);
        return {
          stream: new ReadableStream({
            start(controller) {
              controller.enqueue({ type: 'stream-start', warnings: [] });
              controller.enqueue({
                type: 'response-metadata',
                id: 'id-1',
                modelId: 'mock-model-id',
                timestamp: new Date(0),
              });
              controller.enqueue({ type: 'text-start', id: 'text-1' });
              abortSignal?.addEventListener(
                'abort',
                () => {
                  const error = new Error('Aborted');
                  error.name = 'AbortError';
                  controller.error(error);
                },
                { once: true },
              );
            },
          }),
          rawCall: { rawPrompt: null, rawSettings: {} },
          warnings: [],
        };
      }
      return {
        stream: convertArrayToReadableStream(
          callCount === 1
            ? [
                { type: 'stream-start', warnings: [] },
                { type: 'response-metadata', id: 'id-0', modelId: 'mock-model-id', timestamp: new Date(0) },
                {
                  type: 'tool-call',
                  toolCallType: 'function',
                  toolCallId: 'call-1',
                  toolName: tool.name,
                  input: JSON.stringify(tool.args),
                  providerExecuted: false,
                },
                {
                  type: 'finish',
                  finishReason: 'tool-calls',
                  usage: { inputTokens: 10, outputTokens: 20, totalTokens: 30 },
                },
              ]
            : [
                { type: 'stream-start', warnings: [] },
                { type: 'response-metadata', id: 'id-1', modelId: 'mock-model-id', timestamp: new Date(0) },
                { type: 'text-start', id: 'text-1' },
                { type: 'text-delta', id: 'text-1', delta: 'done' },
                { type: 'text-end', id: 'text-1' },
                {
                  type: 'finish',
                  finishReason: 'stop',
                  usage: { inputTokens: 10, outputTokens: 20, totalTokens: 30 },
                },
              ],
        ),
        rawCall: { rawPrompt: null, rawSettings: {} },
        warnings: [],
      };
    },
  });
}

describe('DurableAgent approval resume data', () => {
  let pubsub: EventEmitterPubSub;

  beforeEach(() => {
    pubsub = new EventEmitterPubSub();
  });

  afterEach(async () => {
    globalRunRegistry.clear();
    await pubsub.close();
  });

  it('does not recreate the registry key when an evented approval stream is cleaned up before FINISH completes', async () => {
    const memory = new MockMemory();
    memory.getMergedThreadConfig = () => ({ generateTitle: true });

    const approvalTool = createTool({
      id: 'approvalTool',
      description: 'approval-gated tool',
      inputSchema: z.object({ value: z.string() }),
      requireApproval: true,
      execute: async () => 'ok',
    });
    const baseAgent = new Agent({
      id: 'evented-approval-cleanup-agent',
      name: 'Evented Approval Cleanup Agent',
      instructions: 'Use the approval tool.',
      model: createToolCallThenTextModel({ name: 'approvalTool', args: { value: 'test' } }) as LanguageModelV2,
      memory,
      tools: { approvalTool },
    });
    let resolveTitle!: (title: string) => void;
    const titlePending = new Promise<string>(resolve => {
      resolveTitle = resolve;
    });
    const generateTitle = vi.spyOn(baseAgent, 'genTitle').mockReturnValue(titlePending);
    const eventedAgent = createEventedAgent({ agent: baseAgent, pubsub });
    new Mastra({
      logger: false,
      storage: new MockStore(),
      agents: { eventedApprovalCleanupAgent: eventedAgent },
    });

    let suspendedData: unknown;
    const initial = await eventedAgent.stream('Run the approval tool', {
      memory: { thread: 'evented-approval-cleanup-thread', resource: 'evented-approval-cleanup-resource' },
      onSuspended: data => {
        suspendedData = data;
      },
    });
    await vi.waitFor(() => expect(suspendedData).toMatchObject({ type: 'approval', toolCallId: 'call-1' }));

    let finishData: unknown;
    const resumed = await eventedAgent.resume(
      initial.runId,
      { approved: true },
      {
        onFinish: data => {
          finishData = data;
        },
      },
    );
    await vi.waitFor(() => expect(finishData).toBeDefined());
    expect(generateTitle).toHaveBeenCalledTimes(1);

    const workflowExecution = globalRunRegistry.get(initial.runId)?.workflowExecution;
    expect(workflowExecution).toBeDefined();

    resumed.cleanup();
    initial.cleanup();

    resolveTitle('Generated title');
    await workflowExecution;

    await vi.waitFor(() => expect([...globalRunRegistry.keys()]).not.toContain(initial.runId));
    await new Promise(r => setTimeout(r, 50));
    expect([...globalRunRegistry.keys()]).not.toContain(initial.runId);
  });

  it('delivers the resumed persona pins after a warm durable approval resume', async () => {
    const knowledge = new Knowledge({
      storage: new InMemoryStore(),
      pinnedContext: true,
      scopes: { ...knowledgeMemoryScopes(), ...knowledgePersonaScopes() },
    });
    for (const role of ['support', 'sales']) {
      await knowledge.upsertPage({
        scope: `agent:persona:role:${role}`,
        path: 'rules',
        name: 'Rules',
        body: `${role} guidance for this run`,
      });
    }
    const prompts: string[] = [];
    const approvalTool = createTool({
      id: 'approvalTool',
      description: 'approval-gated tool',
      inputSchema: z.object({ value: z.string() }),
      requireApproval: true,
      execute: async () => 'ok',
    });
    const baseAgent = new Agent({
      id: 'persona-resume-agent',
      name: 'Persona Resume Agent',
      instructions: 'Use the approval tool.',
      model: createToolCallThenTextModel({ name: 'approvalTool', args: { value: 'test' } }, false, undefined, prompt =>
        prompts.push(JSON.stringify(prompt)),
      ) as LanguageModelV2,
      tools: { approvalTool },
      memory: new MockMemory(),
      knowledge,
      scopes: ['org:acme'],
      metadata: ({ requestContext }) => ({ persona: { role: requestContext.get('role') } }),
    });
    const durableAgent = createDurableAgent({ agent: baseAgent, pubsub });
    new Mastra({ logger: false, storage: new MockStore(), agents: { personaResumeAgent: durableAgent } });
    const initialContext = new RequestContext();
    initialContext.set('role', 'support');
    let suspendedData: unknown;
    const initial = await durableAgent.stream('Run the approval tool', {
      requestContext: initialContext,
      memory: { thread: 'persona-resume-thread', resource: 'persona-resume-resource' },
      onSuspended: data => {
        suspendedData = data;
      },
    });
    await vi.waitFor(() => expect(suspendedData).toBeDefined());
    expect(prompts).toHaveLength(1);
    expect(prompts[0]).toContain('support guidance for this run');
    const resumedContext = new RequestContext();
    resumedContext.set('role', 'sales');
    const resumed = await durableAgent.resume(initial.runId, { approved: true }, { requestContext: resumedContext });
    await resumed.output.consumeStream();
    expect(prompts).toHaveLength(2);
    const resumedPinSignal = JSON.stringify(JSON.parse(prompts[1]!).at(-1));
    expect(resumedPinSignal).toContain('pinned-knowledge-update');
    expect(resumedPinSignal).toContain('- removed');
    expect(resumedPinSignal).toContain('sales guidance for this run');
    expect(resumedPinSignal).not.toContain('support guidance for this run');
    resumed.cleanup();
    initial.cleanup();
  });

  it('releases settled workflow handles and the external resume abort listener', async () => {
    const createRunSpy = vi.spyOn(Workflow.prototype, 'createRun');
    const approvalTool = createTool({
      id: 'approvalTool',
      description: 'approval-gated tool',
      inputSchema: z.object({ value: z.string() }),
      requireApproval: true,
      execute: async () => 'ok',
    });
    const baseAgent = new Agent({
      id: 'approval-settlement-agent',
      name: 'Approval Settlement Agent',
      instructions: 'Use the approval tool.',
      model: createToolCallThenTextModel({ name: 'approvalTool', args: { value: 'test' } }) as LanguageModelV2,
      tools: { approvalTool },
    });
    const durableAgent = createDurableAgent({ agent: baseAgent, pubsub });
    new Mastra({ logger: false, storage: new MockStore(), agents: { approvalSettlementAgent: durableAgent } });

    let suspendedData: unknown;
    const initial = await durableAgent.stream('Run the approval tool', {
      onSuspended: data => {
        suspendedData = data;
      },
    });
    await vi.waitFor(() => expect(suspendedData).toBeDefined());
    const childWorkflow = createRunSpy.mock.contexts.find(workflow => workflow.id === 'durable-agentic-execution');
    expect(childWorkflow).toBeDefined();
    // The suspension is persisted, so neither workflow keeps the parked run in memory (#30774);
    // resume() rebuilds it from the snapshot.
    await vi.waitFor(() => expect(durableAgent.getWorkflow().runs.has(initial.runId)).toBe(false));
    expect(childWorkflow!.runs.has(initial.runId)).toBe(false);

    const controller = new AbortController();
    const addListener = vi.spyOn(controller.signal, 'addEventListener');
    const removeListener = vi.spyOn(controller.signal, 'removeEventListener');
    const resumed = await durableAgent.resume(initial.runId, { approved: true }, { abortSignal: controller.signal });
    await resumed.output.consumeStream();
    await vi.waitFor(() => expect(durableAgent.getWorkflow().runs.has(initial.runId)).toBe(false));
    expect(childWorkflow!.runs.has(initial.runId)).toBe(false);
    const forwarder = addListener.mock.calls.find(([type]) => type === 'abort')?.[1];
    expect(forwarder).toBeDefined();
    expect(removeListener).toHaveBeenCalledWith('abort', forwarder);

    createRunSpy.mockRestore();
    resumed.cleanup();
    expect(removeListener).toHaveBeenCalledTimes(1);
    initial.cleanup();
  });

  it('continues forwarding external abort after stream cleanup while resume execution is active', async () => {
    let resumeModelStarted!: () => void;
    const started = new Promise<void>(resolve => {
      resumeModelStarted = resolve;
    });
    let modelSignal: AbortSignal | undefined;
    const approvalTool = createTool({
      id: 'approvalTool',
      description: 'approval-gated tool',
      inputSchema: z.object({ value: z.string() }),
      requireApproval: true,
      execute: async () => 'ok',
    });
    const baseAgent = new Agent({
      id: 'approval-cleanup-inflight-agent',
      name: 'Approval Cleanup Inflight Agent',
      instructions: 'Use the approval tool.',
      model: createToolCallThenTextModel({ name: 'approvalTool', args: { value: 'test' } }, true, signal => {
        modelSignal = signal;
        resumeModelStarted();
      }) as LanguageModelV2,
      tools: { approvalTool },
    });
    const durableAgent = createDurableAgent({ agent: baseAgent, pubsub });
    new Mastra({ logger: false, storage: new MockStore(), agents: { approvalCleanupInflightAgent: durableAgent } });

    let suspendedData: unknown;
    const initial = await durableAgent.stream('Run the approval tool', {
      onSuspended: data => {
        suspendedData = data;
      },
    });
    await vi.waitFor(() => expect(suspendedData).toBeDefined());

    const controller = new AbortController();
    const removeListener = vi.spyOn(controller.signal, 'removeEventListener');
    const resumed = await durableAgent.resume(initial.runId, { approved: true }, { abortSignal: controller.signal });
    await started;
    const execution = globalRunRegistry.get(initial.runId)?.workflowExecution;
    expect(execution).toBeDefined();
    resumed.cleanup();
    expect(removeListener).not.toHaveBeenCalled();
    controller.abort();
    await vi.waitFor(() => expect(modelSignal?.aborted).toBe(true));
    await execution;
    expect(removeListener).toHaveBeenCalledTimes(1);
    initial.cleanup();
  });

  it('invokes onAbort when a resumed run is aborted', async () => {
    let resumeModelStarted!: () => void;
    const resumeModelStartedPromise = new Promise<void>(resolve => {
      resumeModelStarted = resolve;
    });
    const approvalTool = createTool({
      id: 'approvalTool',
      description: 'approval-gated tool',
      inputSchema: z.object({ value: z.string() }),
      requireApproval: true,
      execute: async () => 'ok',
    });
    const baseAgent = new Agent({
      id: 'approval-resume-abort-agent',
      name: 'Approval Resume Abort Agent',
      instructions: 'Use the approval tool.',
      model: createToolCallThenTextModel(
        { name: 'approvalTool', args: { value: 'test' } },
        true,
        resumeModelStarted,
      ) as LanguageModelV2,
      tools: { approvalTool },
    });
    const durableAgent = createDurableAgent({ agent: baseAgent, pubsub });
    new Mastra({ logger: false, storage: new MockStore(), agents: { approvalResumeAbortAgent: durableAgent } });

    let suspendedData: unknown;
    const initial = await durableAgent.stream('Run the approval tool', {
      onSuspended: data => {
        suspendedData = data;
      },
    });
    await vi.waitFor(() => expect(suspendedData).toBeDefined());

    const onAbort = vi.fn();
    const onFinish = vi.fn();
    const resumed = await durableAgent.resume(initial.runId, { approved: true }, { onAbort, onFinish });
    await resumeModelStartedPromise;
    resumed.abort();
    await resumed.output.consumeStream().catch(() => undefined);

    expect(onAbort).toHaveBeenCalledTimes(1);
    expect(onFinish).not.toHaveBeenCalled();
    resumed.cleanup();
    initial.cleanup();
  });

  it("does not let the first segment's cleanup tear down a resumed segment", async () => {
    let resumeModelStarted!: () => void;
    const resumeModelStartedPromise = new Promise<void>(resolve => {
      resumeModelStarted = resolve;
    });
    const approvalTool = createTool({
      id: 'approvalTool',
      description: 'approval-gated tool',
      inputSchema: z.object({ value: z.string() }),
      requireApproval: true,
      execute: async () => 'ok',
    });
    const baseAgent = new Agent({
      id: 'approval-segment-owner-agent',
      name: 'Approval Segment Owner Agent',
      instructions: 'Use the approval tool.',
      model: createToolCallThenTextModel(
        { name: 'approvalTool', args: { value: 'test' } },
        true,
        resumeModelStarted,
      ) as LanguageModelV2,
      tools: { approvalTool },
    });
    const durableAgent = createDurableAgent({ agent: baseAgent, pubsub });
    new Mastra({ logger: false, storage: new MockStore(), agents: { approvalSegmentOwnerAgent: durableAgent } });

    let suspendedData: unknown;
    const initial = await durableAgent.stream('Run the approval tool', {
      onSuspended: data => {
        suspendedData = data;
      },
    });
    await vi.waitFor(() => expect(suspendedData).toBeDefined());

    const resumed = await durableAgent.resume(initial.runId, { approved: true });
    await resumeModelStartedPromise;

    initial.cleanup();
    await new Promise(r => setTimeout(r, 100));
    expect(globalRunRegistry.get(initial.runId)).toBeDefined();
    expect(durableAgent.runRegistry.has(initial.runId)).toBe(true);

    resumed.abort();
    await resumed.output.consumeStream().catch(() => undefined);
    resumed.cleanup();
    await vi.waitFor(() => expect(globalRunRegistry.get(initial.runId)).toBeUndefined());
  });

  // cleanup() on a resume() handle while the resumed run is still going used to release the
  // reader at once, so the run's FINISH never reached the output: onFinish and title
  // generation were skipped and the global registry key stayed until its TTL. It must wait
  // for the run to settle, as stream()'s cleanup() does. (COR-1422)
  describe.each([
    ['durable', createDurableAgent],
    ['evented', createEventedAgent],
  ] as const)('%s', (_engine, createAgent) => {
    it('finishes the resumed run when its handle is cleaned up mid-run', async () => {
      const memory = new MockMemory();
      memory.getMergedThreadConfig = () => ({ generateTitle: true });

      let releaseResumedModel!: () => void;
      const resumedModelGate = new Promise<void>(resolve => {
        releaseResumedModel = resolve;
      });
      let resumedModelStarted!: () => void;
      const resumedModelStartedPromise = new Promise<void>(resolve => {
        resumedModelStarted = resolve;
      });
      const textModel = createToolCallThenTextModel({ name: 'approvalTool', args: { value: 'test' } });
      let calls = 0;
      const model = new MockLanguageModelV2({
        doStream: async options => {
          if (++calls > 1) {
            resumedModelStarted();
            await resumedModelGate;
          }
          return textModel.doStream(options);
        },
      });

      const approvalTool = createTool({
        id: 'approvalTool',
        description: 'approval-gated tool',
        inputSchema: z.object({ value: z.string() }),
        requireApproval: true,
        execute: async () => 'ok',
      });
      const baseAgent = new Agent({
        id: 'resume-cleanup-midrun-agent',
        name: 'Resume Cleanup Midrun Agent',
        instructions: 'Use the approval tool.',
        model: model as LanguageModelV2,
        memory,
        tools: { approvalTool },
      });
      const generateTitle = vi.spyOn(baseAgent, 'genTitle').mockResolvedValue('Generated title');
      const agent = createAgent({ agent: baseAgent, pubsub });
      new Mastra({ logger: false, storage: new MockStore(), agents: { resumeCleanupMidrunAgent: agent } });

      let suspendedData: unknown;
      const initial = await agent.stream('Run the approval tool', {
        memory: { thread: 'resume-cleanup-midrun-thread', resource: 'resume-cleanup-midrun-resource' },
        onSuspended: data => {
          suspendedData = data;
        },
      });
      await vi.waitFor(() => expect(suspendedData).toMatchObject({ type: 'approval', toolCallId: 'call-1' }));
      expect(generateTitle).not.toHaveBeenCalled();

      const onFinish = vi.fn();
      const resumed = await agent.resume(initial.runId, { approved: true }, { onFinish });
      await resumedModelStartedPromise;
      const workflowExecution = globalRunRegistry.get(initial.runId)?.workflowExecution;
      expect(workflowExecution).toBeDefined();

      resumed.cleanup();
      releaseResumedModel();
      await workflowExecution;

      await vi.waitFor(() => expect(onFinish).toHaveBeenCalledTimes(1));
      expect(onFinish.mock.calls[0]![0]).toMatchObject({ text: 'done' });
      await vi.waitFor(() => expect(generateTitle).toHaveBeenCalledTimes(1));
      await vi.waitFor(() => expect(globalRunRegistry.has(initial.runId)).toBe(false));
      expect(agent.runRegistry.has(initial.runId)).toBe(false);

      initial.cleanup();
    });
  });

  it('releases the run when resume setup fails', async () => {
    const approvalTool = createTool({
      id: 'approvalTool',
      description: 'approval-gated tool',
      inputSchema: z.object({ value: z.string() }),
      requireApproval: true,
      execute: async () => 'ok',
    });
    const baseAgent = new Agent({
      id: 'approval-resume-fail-agent',
      name: 'Approval Resume Fail Agent',
      instructions: 'Use the approval tool.',
      model: createToolCallThenTextModel({ name: 'approvalTool', args: { value: 'test' } }) as LanguageModelV2,
      tools: { approvalTool },
    });
    const durableAgent = createDurableAgent({ agent: baseAgent, pubsub });
    const storage = new MockStore();
    new Mastra({ logger: false, storage, agents: { approvalResumeFailAgent: durableAgent } });

    let suspendedData: unknown;
    const initial = await durableAgent.stream('Run the approval tool', {
      onSuspended: data => {
        suspendedData = data;
      },
    });
    await vi.waitFor(() => expect(suspendedData).toBeDefined());

    const workflows = (await storage.getStore('workflows'))!;
    vi.spyOn(workflows, 'getWorkflowRunById').mockRejectedValue(new Error('storage down'));
    await expect(durableAgent.resume(initial.runId, { approved: true })).rejects.toThrow('storage down');

    initial.cleanup();
    await vi.waitFor(() => {
      expect(globalRunRegistry.has(initial.runId)).toBe(false);
      expect(durableAgent.runRegistry.has(initial.runId)).toBe(false);
    });
  });
});
