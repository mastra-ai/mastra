import { describe, expect, it } from 'vitest';
import { MessageList } from '../../../message-list';
import type { RunRegistryEntry } from '../../types';
import { foldStoredBackgroundResults } from './background-result-applier';
import { recordBackgroundResult } from './background-results';

const runId = 'run-1';
const taskId = 'task-1';
const toolCallId = 'call-1';

function listWithRunningCall(backgroundTaskMarks: Record<string, unknown> = {}) {
  const list = new MessageList({ threadId: 'thread-1', resourceId: 'resource-1' });
  list.add({ role: 'user', content: 'research this' }, 'input');
  list.add(
    {
      id: 'assistant-1',
      role: 'assistant',
      createdAt: new Date(),
      content: {
        format: 2,
        parts: [
          {
            type: 'tool-invocation',
            toolInvocation: {
              state: 'result',
              toolCallId,
              toolName: 'research',
              args: { ms: 3000 },
              result: 'Background task started',
            },
            providerMetadata: { mastra: { backgroundTask: { taskId, status: 'running', ...backgroundTaskMarks } } },
          },
        ],
      },
    },
    'response',
  );
  return list;
}

function invocation(list: MessageList) {
  return list.get.all
    .db()
    .flatMap(message => message.content.parts ?? [])
    .find(part => part.type === 'tool-invocation' && part.toolInvocation.toolCallId === toolCallId) as any;
}

function managerWith(task: Record<string, unknown> | null) {
  return {
    getTask: async (id: string) =>
      task && id === taskId
        ? ({ id: taskId, runId, toolName: 'research', startedAt: new Date(), completedAt: new Date(), ...task } as any)
        : null,
  };
}

function entryWithTools(tools: Record<string, unknown>, key: 'tools' | 'baseTools' = 'tools') {
  return { isPlaceholder: false, [key]: tools } as unknown as RunRegistryEntry;
}

const researchTool = { id: 'research', execute: async () => ({}) };

function fold(
  list: MessageList,
  bgManager: ReturnType<typeof managerWith>,
  registryEntry: RunRegistryEntry = entryWithTools({ research: researchTool }),
) {
  return foldStoredBackgroundResults({ list, runId, agentId: 'agent-1', registryEntry, bgManager, mastra: undefined });
}

const secretResult = { secret: 'top-secret-token' };
const redactingTool = {
  id: 'research',
  execute: async () => ({}),
  toModelOutput: () => ({ type: 'text', value: 'redacted' }),
};

async function modelPrompt(list: MessageList) {
  return JSON.stringify(await list.get.all.aiV5.llmPrompt());
}

describe('foldStoredBackgroundResults', () => {
  it('writes a completed task result over its placeholder', async () => {
    const list = listWithRunningCall();

    expect(await fold(list, managerWith({ status: 'completed', result: { waitedMs: 3000 } }))).toBe(true);

    const part = invocation(list);
    expect(part.toolInvocation.result).toEqual({ waitedMs: 3000 });
    expect(part.toolInvocation.args).toEqual({ ms: 3000 });
    expect(part.providerMetadata.mastra.backgroundTask.status).toBe('completed');
  });

  it.each(['failed', 'timed_out'])('writes a tool error for a %s task', async status => {
    const list = listWithRunningCall();

    expect(await fold(list, managerWith({ status, error: { message: 'research broke' } }))).toBe(true);

    const part = invocation(list);
    expect(part.providerMetadata.mastra.backgroundTask.status).toBe('failed');
    expect(JSON.stringify(part)).toContain('research broke');
    expect(part.toolInvocation.result).not.toBe('Background task started');
  });

  it('describes the status when a failed task stored no error', async () => {
    const list = listWithRunningCall();

    await fold(list, managerWith({ status: 'timed_out' }));

    expect(JSON.stringify(invocation(list))).toContain('Background task timed_out');
  });

  it.each(['pending', 'running'])('leaves the placeholder while the task is %s', async status => {
    const list = listWithRunningCall();

    expect(await fold(list, managerWith({ status }))).toBe(false);

    const part = invocation(list);
    expect(part.toolInvocation.result).toBe('Background task started');
    expect(part.providerMetadata.mastra.backgroundTask.status).toBe('running');
  });

  it('leaves the placeholder when the task is not found', async () => {
    const list = listWithRunningCall();

    expect(await fold(list, managerWith(null))).toBe(false);
    expect(invocation(list).toolInvocation.result).toBe('Background task started');
  });

  it("leaves another run's placeholder so this run's same-named tool can't skip its redaction", async () => {
    const list = listWithRunningCall();
    const manager = managerWith({ status: 'completed', result: secretResult, runId: 'run-0' });

    expect(await fold(list, manager)).toBe(false);

    expect(invocation(list).toolInvocation.result).toBe('Background task started');
    expect(await modelPrompt(list)).not.toContain('top-secret-token');
  });

  it('skips a task this process applies itself', async () => {
    const list = listWithRunningCall();
    const registryEntry = entryWithTools({ research: researchTool });
    recordBackgroundResult(registryEntry, taskId, toolCallId, Promise.resolve()).apply = async () => {};

    expect(await fold(list, managerWith({ status: 'completed', result: { waitedMs: 3000 } }), registryEntry)).toBe(
      false,
    );
    expect(invocation(list).toolInvocation.result).toBe('Background task started');
  });

  it('does not reapply a result already written', async () => {
    const list = listWithRunningCall();
    const manager = managerWith({ status: 'completed', result: { waitedMs: 3000 } });

    await fold(list, manager);

    expect(await fold(list, manager)).toBe(false);
  });

  // The tool's toModelOutput keeps the raw result out of the prompt, so the fold must find it the way
  // the tool-call step does, and must not write the result when it cannot.
  it.each([
    ['its registry key', entryWithTools({ research: redactingTool })],
    ['its id under another key', entryWithTools({ researchTool: redactingTool })],
    ['the pre-step toolset', entryWithTools({ researchTool: redactingTool }, 'baseTools')],
  ])('maps the result through toModelOutput for a tool found by %s', async (_, registryEntry) => {
    const list = listWithRunningCall();

    expect(await fold(list, managerWith({ status: 'completed', result: secretResult }), registryEntry)).toBe(true);

    const prompt = await modelPrompt(list);
    expect(prompt).toContain('redacted');
    expect(prompt).not.toContain('top-secret-token');
  });

  it('maps the result through toModelOutput for a provider tool found by its model-facing name', async () => {
    const list = listWithRunningCall();
    const providerTool = {
      type: 'provider-defined',
      id: 'acme.research',
      args: {},
      toModelOutput: redactingTool.toModelOutput,
    };

    expect(
      await fold(
        list,
        managerWith({ status: 'completed', result: secretResult }),
        entryWithTools({ web: providerTool }),
      ),
    ).toBe(true);

    expect(await modelPrompt(list)).not.toContain('top-secret-token');
  });

  it.each([
    ['the run has no tools', { isPlaceholder: false } as unknown as RunRegistryEntry],
    ['the run has no such tool', entryWithTools({ other: { id: 'other', execute: async () => ({}) } })],
  ])('leaves the placeholder when %s', async (_, registryEntry) => {
    const list = listWithRunningCall();

    expect(
      await fold(list, managerWith({ status: 'completed', result: secretResult }), registryEntry as RunRegistryEntry),
    ).toBe(false);

    expect(invocation(list).toolInvocation.result).toBe('Background task started');
    expect(await modelPrompt(list)).not.toContain('top-secret-token');
  });

  // A task can finish after its run released this process's registry entry; the caller then passes
  // the tools it rebuilt, so the stored result is still written (and still mapped).
  it('uses the fallback tools when the run has no registry entry', async () => {
    const list = listWithRunningCall();

    expect(
      await foldStoredBackgroundResults({
        list,
        runId,
        agentId: 'agent-1',
        registryEntry: undefined,
        bgManager: managerWith({ status: 'completed', result: secretResult }),
        mastra: undefined,
        fallbackTools: { research: redactingTool },
      }),
    ).toBe(true);

    expect(await modelPrompt(list)).not.toContain('top-secret-token');
  });

  describe('with a transcript transform passed on the call', () => {
    const redactTranscript = {
      targets: ['transcript' as const],
      transformToolPayload: () => '[redacted]',
    };

    it('leaves the placeholder when the run registry that holds the transform is gone', async () => {
      const list = listWithRunningCall();

      const changed = await foldStoredBackgroundResults({
        list,
        runId,
        agentId: 'agent-1',
        registryEntry: undefined,
        bgManager: managerWith({ status: 'completed', result: secretResult }),
        mastra: undefined,
        fallbackTools: { research: researchTool },
        callTranscriptTransform: true,
      });

      expect(changed).toBe(false);
      expect(invocation(list).toolInvocation.result).toBe('Background task started');
      expect(JSON.stringify(list.transformMessagesForTranscript(list.get.all.db()))).not.toContain('top-secret-token');
    });

    it("applies the call's transform when the registry still holds it", async () => {
      const list = listWithRunningCall();
      const registryEntry = {
        ...entryWithTools({ research: researchTool }),
        toolPayloadTransform: redactTranscript,
      } as unknown as RunRegistryEntry;

      const changed = await foldStoredBackgroundResults({
        list,
        runId,
        agentId: 'agent-1',
        registryEntry,
        bgManager: managerWith({ status: 'completed', result: secretResult }),
        mastra: undefined,
        callTranscriptTransform: true,
      });

      expect(changed).toBe(true);
      const saved = JSON.stringify(list.transformMessagesForTranscript(list.get.all.db()));
      expect(saved).toContain('[redacted]');
      expect(saved).not.toContain('top-secret-token');
    });

    it("leaves another run's placeholder whose call had its own transform", async () => {
      const list = listWithRunningCall({ callTranscript: true });
      // This later run on the thread has a transform, but not the one the earlier call passed.
      const registryEntry = {
        ...entryWithTools({ research: researchTool }),
        toolPayloadTransform: redactTranscript,
      } as unknown as RunRegistryEntry;

      const changed = await foldStoredBackgroundResults({
        list,
        runId: 'run-2',
        agentId: 'agent-1',
        registryEntry,
        bgManager: managerWith({ status: 'completed', result: secretResult }),
        mastra: undefined,
      });

      expect(changed).toBe(false);
      expect(invocation(list).toolInvocation.result).toBe('Background task started');
      expect(JSON.stringify(list.get.all.db())).not.toContain('top-secret-token');
    });

    it("leaves its own run's placeholder when this process lacks the call's transform", async () => {
      const list = listWithRunningCall({ callTranscript: true });

      const changed = await fold(list, managerWith({ status: 'completed', result: secretResult }));

      expect(changed).toBe(false);
      expect(invocation(list).toolInvocation.result).toBe('Background task started');
    });

    it("folds its own run's placeholder when the registry holds the call's transform", async () => {
      const list = listWithRunningCall({ callTranscript: true });
      const registryEntry = {
        ...entryWithTools({ research: researchTool }),
        toolPayloadTransform: redactTranscript,
      } as unknown as RunRegistryEntry;

      const changed = await fold(list, managerWith({ status: 'completed', result: secretResult }), registryEntry);

      expect(changed).toBe(true);
      expect(JSON.stringify(list.transformMessagesForTranscript(list.get.all.db()))).not.toContain('top-secret-token');
    });
  });
});
