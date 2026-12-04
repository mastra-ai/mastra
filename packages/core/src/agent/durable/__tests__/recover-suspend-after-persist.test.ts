/**
 * Recovery that suspends must hold its suspension events until the suspended
 * snapshot is saved, like start() and resume() (#26435, #30633). Otherwise a
 * client can answer a question whose run `resume()` then rejects.
 */

import { MockLanguageModelV2, convertArrayToReadableStream } from '@internal/ai-sdk-v5/test';
import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import type { WorkflowRunState } from '../../../workflows/types';
import { DurableStepIds } from '../constants';

type SnapshotRow = { workflowName: string; runId: string; resourceId?: string; snapshot: WorkflowRunState };

function toolCallModel() {
  return new MockLanguageModelV2({
    doStream: async () => ({
      rawCall: { rawPrompt: null, rawSettings: {} },
      warnings: [],
      stream: convertArrayToReadableStream<any>([
        { type: 'stream-start', warnings: [] },
        { type: 'response-metadata', id: 'id-0', modelId: 'mock', timestamp: new Date(0) },
        { type: 'tool-call', toolCallId: 'call-1', toolName: 'askUser', input: '{"question":"which order?"}' },
        { type: 'finish', finishReason: 'tool-calls', usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 } },
      ]),
    }),
  });
}

// A fresh module graph per process keeps the run registry and recovery claims
// from leaking between the crashed run and its recovery.
async function startProcess() {
  vi.resetModules();
  const [{ Mastra }, { InMemoryStore }, { createTool }, { Agent }, { createDurableAgent }] = await Promise.all([
    import('../../../mastra'),
    import('../../../storage'),
    import('../../../tools'),
    import('../../agent'),
    import('../create-durable-agent'),
  ]);
  const askUser = createTool({
    id: 'askUser',
    description: 'Ask the user',
    inputSchema: z.object({ question: z.string() }),
    suspendSchema: z.object({ question: z.string() }),
    resumeSchema: z.object({ answer: z.string() }),
    execute: async (input, context: any) => context.agent.suspend({ question: input.question }),
  });
  const agent = new Agent({
    id: 'support',
    name: 'support',
    instructions: 'help',
    model: toolCallModel(),
    tools: { askUser },
  });
  // v1 writes every snapshot through persistWorkflowSnapshot, so the test can capture and fail them there.
  const durableAgent = createDurableAgent({ agent, storageVersion: 1 });
  const mastra = new Mastra({
    agents: { durableAgent },
    storage: new InMemoryStore(),
    logger: false,
    recovery: { durableAgents: 'auto' },
  });
  const workflows = (await mastra.getStorage()!.getStore('workflows'))!;
  return { durableAgent, workflows };
}

describe('recovered runs defer suspension events (#30633)', () => {
  it('does not announce a suspension from recovery when saving the suspended snapshot fails', async () => {
    const original = await startProcess();
    const rows = new Map<string, SnapshotRow>();
    let crashRows: SnapshotRow[] | undefined;
    const persist = original.workflows.persistWorkflowSnapshot.bind(original.workflows);
    original.workflows.persistWorkflowSnapshot = async args => {
      rows.set(`${args.workflowName}:${args.runId}`, structuredClone(args) as SnapshotRow);
      if (!crashRows && args.workflowName === DurableStepIds.AGENTIC_EXECUTION && args.snapshot.status === 'running') {
        crashRows = [...rows.values()].map(row => structuredClone(row));
      }
      return persist(args);
    };
    const first = await original.durableAgent.stream('where is my order', { maxSteps: 3 });
    for await (const chunk of first.fullStream) if (chunk.type === 'tool-call-suspended') break;
    expect(crashRows).toBeDefined();

    const recovering = await startProcess();
    for (const row of crashRows!) await recovering.workflows.persistWorkflowSnapshot(row);
    const persistRecovered = recovering.workflows.persistWorkflowSnapshot.bind(recovering.workflows);
    recovering.workflows.persistWorkflowSnapshot = async args => {
      if (args.snapshot.status === 'suspended') throw new Error('storage down');
      return persistRecovered(args);
    };

    const recovered = await recovering.durableAgent.recover(first.runId);
    const types: string[] = [];
    for await (const chunk of recovered.fullStream) types.push(chunk.type);

    expect(types, types.join(', ')).toContain('tool-call');
    expect(types, types.join(', ')).not.toContain('tool-call-suspended');
  });
});
