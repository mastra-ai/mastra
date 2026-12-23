import { convertArrayToReadableStream, MockLanguageModelV2 } from '@internal/ai-sdk-v5/test';
import { describe, expect, it } from 'vitest';
import { z } from 'zod/v4';
import { Agent } from '../../agent';
import { Mastra } from '../../mastra';
import { InMemoryStore } from '../../storage';
import { createTool } from '../../tools';
import { packStepResponseMessages, unpackStepResponseMessages } from './step-response-messages';

const usage = { inputTokens: 1, outputTokens: 1, totalTokens: 2 };
const READS = 4;

/** Reads READS times, asks for approval, then answers. Each call is a new process's setup. */
function setup(storage: InMemoryStore, calls: { count: number }) {
  const seenSteps: any[][] = [];
  const model = new MockLanguageModelV2({
    doStream: async () => {
      const call = ++calls.count;
      const done = call > READS + 1;
      return {
        stream: convertArrayToReadableStream([
          { type: 'stream-start', warnings: [] },
          ...(done
            ? [
                { type: 'text-start' as const, id: 't' },
                { type: 'text-delta' as const, id: 't', delta: 'done' },
                { type: 'text-end' as const, id: 't' },
              ]
            : [
                {
                  type: 'tool-call' as const,
                  toolCallId: `call-${call}`,
                  toolName: call <= READS ? 'read' : 'approve',
                  input: '{}',
                },
              ]),
          { type: 'finish', finishReason: done ? 'stop' : 'tool-calls', usage },
        ]),
      };
    },
  });
  const agent = new Agent({
    id: 'reader',
    name: 'reader',
    instructions: 'Read, then ask.',
    model,
    inputProcessors: [
      {
        id: 'steps-seen',
        processInputStep: async ({ steps }) => {
          seenSteps.push(JSON.parse(JSON.stringify(steps)));
          return {};
        },
      },
    ],
    tools: {
      read: createTool({
        id: 'read',
        description: 'Reads a file',
        inputSchema: z.object({}),
        execute: async () => ({ text: `PAYLOAD${'x'.repeat(1_000)}` }),
      }),
      approve: createTool({
        id: 'approve',
        description: 'Needs approval',
        inputSchema: z.object({}),
        requireApproval: true,
        execute: async () => ({ ok: true }),
      }),
    },
  });
  new Mastra({ agents: { reader: agent }, storage, logger: false });
  return { agent, seenSteps };
}

const toolResultIds = (step: any) =>
  step.response.messages.flatMap((message: any) =>
    message.role === 'tool' ? message.content.map((part: any) => part.toolCallId) : [],
  );

describe('step messages in a suspended run snapshot (#32811)', () => {
  it('stores each tool result once in the step messages and restores every list on resume', async () => {
    const storage = new InMemoryStore();
    const calls = { count: 0 };
    const first = setup(storage, calls);
    const stream = await first.agent.stream('go', { maxSteps: 10 });
    await stream.consumeStream();

    const workflows = (await storage.getStore('workflows'))!;
    const { runs } = await workflows.listWorkflowRuns({});
    const snapshot = runs
      .map(run => (typeof run.snapshot === 'string' ? JSON.parse(run.snapshot) : run.snapshot))
      .find(candidate => candidate.context['llm-execution']);
    expect(snapshot.status).toBe('suspended');
    const stored = JSON.stringify(
      snapshot.context['llm-execution'].output.output.steps.map((step: any) => step.response.messages),
    );
    expect(stored.split('PAYLOAD').length - 1).toBe(READS);

    const second = setup(storage, calls);
    const resumed = await second.agent.approveToolCall({ runId: stream.runId, toolCallId: `call-${READS + 1}` });
    await resumed.consumeStream();
    expect(await resumed.text).toContain('done');

    const steps = second.seenSteps.at(-1)!;
    expect(steps.map(toolResultIds)).toEqual([
      [],
      ['call-1'],
      ['call-1', 'call-2'],
      ['call-1', 'call-2', 'call-3'],
      ['call-1', 'call-2', 'call-3', 'call-4'],
    ]);
    expect(JSON.stringify(steps)).not.toContain('__sharedMessageCount');
    // The steps the first process saw before it stopped come back unchanged.
    const before = first.seenSteps.at(-1)!;
    expect(steps.slice(0, before.length).map(step => step.response.messages)).toEqual(
      before.map(step => step.response.messages),
    );
  });

  it('restores lists that shrank, changed or are missing', () => {
    const steps = [
      { response: { messages: ['a', 'b'] } },
      { response: { messages: ['a', 'c', 'd'] } },
      { response: {} },
      { response: { messages: ['a'] } },
      { response: { messages: [] } },
      { response: { messages: ['e'] } },
    ];
    const packed = packStepResponseMessages(steps);
    expect(packed[1]!.response.messages).toEqual(['c', 'd']);
    expect(packStepResponseMessages(packed)).toBe(packed);
    expect(unpackStepResponseMessages(JSON.parse(JSON.stringify(packed)))).toEqual(steps);
    expect(unpackStepResponseMessages(steps)).toBe(steps);
  });
});
