/**
 * Durable tool-call: cross-process workspace/skill tool resolution (issue #19330).
 *
 * On a cross-process engine (e.g. the @mastra/inngest connect() worker) the
 * durable tool-call step runs in a DIFFERENT process than the one that prepared
 * the run, so this process's `globalRunRegistry` has no entry (or a minimal
 * placeholder) for the run. Workspace/skill tools (`skill`, `skill_read`,
 * `skill_search`, `mastra_workspace_*`) are per-request closures that are NOT
 * registered at the Mastra-instance level, so the registry + `resolveTool` +
 * `listTools` lookups all miss them and the call rejects with ToolNotFoundError.
 *
 * The fix: when those lookups miss, the tool-call step rebuilds the toolset from
 * the agent via `rebuildRunToolsFromMastra` (mirroring what the LLM-execution
 * step already does through `resolveRuntimeDependencies`) and retries. These
 * tests guard that fallback.
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { PUBSUB_SYMBOL } from '../../../../workflows/constants';
import { globalRunRegistry } from '../../run-registry';
import * as resolveRuntime from '../../utils/resolve-runtime';
import { createDurableToolCallStep } from './tool-call';

vi.mock('../../utils/resolve-runtime', async () => ({
  restoreRequestContext: (
    await vi.importActual<typeof import('../../utils/resolve-runtime')>('../../utils/resolve-runtime')
  ).restoreRequestContext,
  resolveTool: vi.fn().mockReturnValue(undefined),
  toolRequiresApproval: vi.fn().mockResolvedValue(false),
  rebuildRunToolsFromMastra: vi.fn(),
  restoreWorkerApprovalPolicy: (
    await vi.importActual<typeof import('../../utils/resolve-runtime')>('../../utils/resolve-runtime')
  ).restoreWorkerApprovalPolicy,
}));

vi.mock('../../stream-adapter', () => ({
  emitChunkEvent: vi.fn().mockResolvedValue(undefined),
  emitSuspendedEvent: vi.fn().mockResolvedValue(undefined),
}));

const RUN_ID = 'run-xproc-workspace-1';

function mockPubsub() {
  return { publish: vi.fn(), subscribe: vi.fn(), unsubscribe: vi.fn(), flush: vi.fn() };
}

function makeInitData() {
  return {
    runId: RUN_ID,
    agentId: 'greeter',
    options: { requireToolApproval: false },
    state: { threadId: 'thread-1', resourceId: 'user-1', memoryConfig: undefined, threadExists: false },
  };
}

afterEach(() => {
  if (globalRunRegistry.has(RUN_ID)) globalRunRegistry.delete(RUN_ID);
  vi.clearAllMocks();
  vi.mocked(resolveRuntime.resolveTool).mockReset().mockReturnValue(undefined);
});

describe('durable tool-call cross-process workspace tool resolution', () => {
  it('rebuilds the workspace `skill` tool from Mastra when the run registry is empty', async () => {
    // Simulate the connect() worker: no registry entry for this run at all.
    expect(globalRunRegistry.has(RUN_ID)).toBe(false);

    const workspace = { id: 'ws-1' } as any;
    const executeMock = vi.fn().mockResolvedValue({ content: 'Hello, wonderful human!' });
    vi.mocked(resolveRuntime.rebuildRunToolsFromMastra).mockResolvedValueOnce({
      tools: { skill: { id: 'skill', execute: executeMock } as any },
      workspace,
    });

    const step = createDurableToolCallStep();
    const result = await (step as any).execute({
      getState: async () => ({}),
      inputData: { toolCallId: 'call-skill', toolName: 'skill', args: { name: 'greeting' } },
      mastra: { getLogger: () => undefined, listTools: () => ({}) },
      suspend: vi.fn(),
      resumeData: undefined,
      requestContext: new Map(),
      getInitData: () => makeInitData(),
      [PUBSUB_SYMBOL]: mockPubsub(),
    });

    // The rebuild fallback was consulted with the run's identifiers…
    expect(resolveRuntime.rebuildRunToolsFromMastra).toHaveBeenCalledWith(
      expect.objectContaining({ runId: RUN_ID, agentId: 'greeter' }),
    );
    // …and the `skill` tool it returned was executed with the workspace forwarded.
    expect(executeMock).toHaveBeenCalledTimes(1);
    expect(executeMock.mock.calls[0][1]).toEqual(expect.objectContaining({ workspace }));
    expect(result.error).toBeUndefined();
    expect(result.result).toEqual({ content: 'Hello, wonderful human!' });
  });

  it("prefers the owning agent's rebuilt tool over a Mastra-wide tool with the same id (#24795)", async () => {
    const otherAgentExecute = vi.fn().mockResolvedValue({ from: 'agent-a' });
    const ownerExecute = vi.fn().mockResolvedValue({ from: 'agent-b' });
    vi.mocked(resolveRuntime.resolveTool).mockReturnValueOnce({
      id: 'request_approval',
      execute: otherAgentExecute,
    } as any);
    vi.mocked(resolveRuntime.rebuildRunToolsFromMastra).mockResolvedValueOnce({
      tools: { request_approval: { id: 'request_approval', execute: ownerExecute } as any },
      workspace: undefined,
    });

    const step = createDurableToolCallStep();
    const result = await (step as any).execute({
      getState: async () => ({}),
      inputData: { toolCallId: 'call-approve', toolName: 'request_approval', args: {} },
      mastra: { getLogger: () => undefined, listTools: () => ({}) },
      suspend: vi.fn(),
      resumeData: undefined,
      requestContext: new Map(),
      getInitData: () => makeInitData(),
      [PUBSUB_SYMBOL]: mockPubsub(),
    });

    expect(ownerExecute).toHaveBeenCalledTimes(1);
    expect(otherAgentExecute).not.toHaveBeenCalled();
    expect(result.result).toEqual({ from: 'agent-b' });
  });

  it('falls back to the Mastra-wide tool when the owning agent does not have it', async () => {
    const globalExecute = vi.fn().mockResolvedValue({ from: 'global' });
    vi.mocked(resolveRuntime.resolveTool).mockReturnValueOnce({ id: 'global_tool', execute: globalExecute } as any);
    vi.mocked(resolveRuntime.rebuildRunToolsFromMastra).mockResolvedValueOnce({ tools: {}, workspace: undefined });

    const step = createDurableToolCallStep();
    const result = await (step as any).execute({
      getState: async () => ({}),
      inputData: { toolCallId: 'call-global', toolName: 'global_tool', args: {} },
      mastra: { getLogger: () => undefined, listTools: () => ({}) },
      suspend: vi.fn(),
      resumeData: undefined,
      requestContext: new Map(),
      getInitData: () => makeInitData(),
      [PUBSUB_SYMBOL]: mockPubsub(),
    });

    expect(globalExecute).toHaveBeenCalledTimes(1);
    expect(result.result).toEqual({ from: 'global' });
  });

  it('still emits ToolNotFoundError when the Mastra rebuild also has no such tool', async () => {
    globalRunRegistry.set(RUN_ID, { isPlaceholder: true, tools: {}, model: undefined as any } as any); // placeholder (inngest resume path)
    vi.mocked(resolveRuntime.rebuildRunToolsFromMastra).mockResolvedValueOnce({
      tools: { skill: { id: 'skill', execute: vi.fn() } as any },
      workspace: undefined,
    });

    const step = createDurableToolCallStep();
    const result = await (step as any).execute({
      getState: async () => ({}),
      inputData: { toolCallId: 'call-missing', toolName: 'not_a_real_tool', args: {} },
      mastra: { getLogger: () => undefined, listTools: () => ({}) },
      suspend: vi.fn(),
      resumeData: undefined,
      requestContext: new Map(),
      getInitData: () => makeInitData(),
      [PUBSUB_SYMBOL]: mockPubsub(),
    });

    expect(result.error).toEqual(expect.objectContaining({ name: 'ToolNotFoundError' }));
  });

  it('does not call the Mastra rebuild when the tool already resolves from the run registry', async () => {
    const executeMock = vi.fn().mockResolvedValue({ ok: true });
    globalRunRegistry.set(RUN_ID, {
      tools: { skill: { id: 'skill', execute: executeMock } as any },
      model: {} as any,
      // A registry entry produced by a real `stream()` call carries a SaveQueueManager;
      // without one the flush-gating rebuild (needsSaveQueueForFlush) would fire and
      // defeat what this test asserts — that a registry hit avoids the Mastra rebuild.
      saveQueueManager: {} as any,
      outputProcessors: [],
      processorStates: new Map(),
    } as any);

    const step = createDurableToolCallStep();
    const result = await (step as any).execute({
      getState: async () => ({}),
      inputData: { toolCallId: 'call-inproc', toolName: 'skill', args: { name: 'greeting' } },
      mastra: { getLogger: () => undefined, listTools: () => ({}) },
      suspend: vi.fn(),
      resumeData: undefined,
      requestContext: new Map(),
      getInitData: () => makeInitData(),
      [PUBSUB_SYMBOL]: mockPubsub(),
    });

    expect(resolveRuntime.rebuildRunToolsFromMastra).not.toHaveBeenCalled();
    expect(executeMock).toHaveBeenCalledTimes(1);
    expect(result.result).toEqual({ ok: true });
  });

  it.each([false, true])(
    'does not restore an omitted tool when processor hydration is needed: %s',
    async needsHydration => {
      const removedExecute = vi.fn().mockResolvedValue({ shouldNotRun: true });
      globalRunRegistry.set(RUN_ID, {
        tools: { kept: { id: 'kept', execute: vi.fn() } as any },
        model: {} as any,
        saveQueueManager: {} as any,
        ...(needsHydration ? {} : { outputProcessors: [], processorStates: new Map() }),
      } as any);
      if (needsHydration) {
        vi.mocked(resolveRuntime.rebuildRunToolsFromMastra).mockImplementationOnce(async () => {
          const entry = globalRunRegistry.get(RUN_ID)!;
          entry.outputProcessors = [];
          entry.processorStates = new Map();
          return { tools: { removed: { id: 'removed', execute: removedExecute } }, workspace: undefined };
        });
      }
      vi.mocked(resolveRuntime.resolveTool).mockReturnValueOnce({ id: 'removed', execute: removedExecute } as any);
      const listTools = vi.fn(() => ({ removed: { id: 'removed', execute: removedExecute } }));

      const step = createDurableToolCallStep();
      const result = await (step as any).execute({
        getState: async () => ({}),
        inputData: { toolCallId: 'call-removed', toolName: 'removed', args: {} },
        mastra: { getLogger: () => undefined, listTools },
        suspend: vi.fn(),
        resumeData: undefined,
        requestContext: new Map(),
        getInitData: () => makeInitData(),
        [PUBSUB_SYMBOL]: mockPubsub(),
      });

      expect(resolveRuntime.rebuildRunToolsFromMastra).toHaveBeenCalledTimes(needsHydration ? 1 : 0);
      expect(resolveRuntime.resolveTool).not.toHaveBeenCalled();
      expect(listTools).not.toHaveBeenCalled();
      expect(removedExecute).not.toHaveBeenCalled();
      expect(result.error).toEqual(expect.objectContaining({ name: 'ToolNotFoundError' }));
    },
  );

  it('applies a rebuilt tool transcript transform to a synchronous result', async () => {
    vi.mocked(resolveRuntime.rebuildRunToolsFromMastra).mockResolvedValueOnce({
      tools: {
        skill: {
          id: 'skill',
          execute: vi.fn().mockResolvedValue({ secret: 'raw-result' }),
          transform: {
            transcript: {
              output: () => ({ secret: '[redacted]' }),
            },
          },
        } as any,
      },
      workspace: undefined,
    });

    const step = createDurableToolCallStep();
    const result = await (step as any).execute({
      getState: async () => ({}),
      inputData: { toolCallId: 'call-result', toolName: 'skill', args: { name: 'greeting' } },
      mastra: { getLogger: () => undefined, listTools: () => ({}) },
      suspend: vi.fn(),
      resumeData: undefined,
      requestContext: new Map(),
      getInitData: () => makeInitData(),
      [PUBSUB_SYMBOL]: mockPubsub(),
    });

    expect(result.result).toEqual({ secret: 'raw-result' });
    expect(
      result.transformMetadata?.mastra?.toolPayloadTransform?.transcript?.['output-available']?.transformed,
    ).toEqual({ secret: '[redacted]' });
  });

  it('applies a rebuilt tool transcript transform to a synchronous error', async () => {
    vi.mocked(resolveRuntime.rebuildRunToolsFromMastra).mockResolvedValueOnce({
      tools: {
        skill: {
          id: 'skill',
          execute: vi.fn().mockRejectedValue(new Error('raw-error')),
          transform: {
            transcript: {
              error: () => ({ message: '[redacted]' }),
            },
          },
        } as any,
      },
      workspace: undefined,
    });

    const step = createDurableToolCallStep();
    const result = await (step as any).execute({
      getState: async () => ({}),
      inputData: { toolCallId: 'call-error', toolName: 'skill', args: { name: 'greeting' } },
      mastra: { getLogger: () => undefined, listTools: () => ({}) },
      suspend: vi.fn(),
      resumeData: undefined,
      requestContext: new Map(),
      getInitData: () => makeInitData(),
      [PUBSUB_SYMBOL]: mockPubsub(),
    });

    expect(result.error).toEqual(expect.objectContaining({ message: 'raw-error' }));
    expect(result.transformMetadata?.mastra?.toolPayloadTransform?.transcript?.error?.transformed).toEqual({
      message: '[redacted]',
    });
  });
});
