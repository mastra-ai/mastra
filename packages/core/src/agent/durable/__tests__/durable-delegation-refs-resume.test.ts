/**
 * `delegation.enableResultReferences` across a durable suspend/resume (#32315).
 *
 * Resuming rebuilds the run's tools, which creates a fresh result registry. The
 * registry is restored from the delegation results already in the conversation,
 * so refs minted before the suspend keep resolving and new refs never reuse an
 * ID the supervisor's model has already seen.
 */

import type { LanguageModelV2 } from '@ai-sdk/provider-v5';
import { MockLanguageModelV2, convertArrayToReadableStream } from '@internal/ai-sdk-v5/test';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { z } from 'zod';
import { EventEmitterPubSub } from '../../../events/event-emitter';
import { Mastra } from '../../../mastra';
import { MockMemory } from '../../../memory/mock';
import { InMemoryStore } from '../../../storage/mock';
import { createTool } from '../../../tools';
import { Agent } from '../../agent';
import { createDurableAgent } from '../create-durable-agent';
import { createEventedAgent } from '../create-evented-agent';
import { globalRunRegistry } from '../run-registry';

const metadata = { type: 'response-metadata', id: 'm', modelId: 'mock', timestamp: new Date(0) };

function textStream(text: string) {
  return convertArrayToReadableStream<any>([
    { type: 'stream-start', warnings: [] },
    metadata,
    { type: 'text-start', id: 't' },
    { type: 'text-delta', id: 't', delta: text },
    { type: 'text-end', id: 't' },
    { type: 'finish', finishReason: 'stop', usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 } },
  ]);
}

function toolCallStream(toolCallId: string, toolName: string, input: unknown) {
  return convertArrayToReadableStream<any>([
    { type: 'stream-start', warnings: [] },
    metadata,
    { type: 'tool-call', toolCallType: 'function', toolCallId, toolName, input: JSON.stringify(input) },
    { type: 'finish', finishReason: 'tool-calls', usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 } },
  ]);
}

function respond(stream: ReturnType<typeof textStream>) {
  return { rawCall: { rawPrompt: null, rawSettings: {} }, warnings: [], stream };
}

type Suspension = 'inside-delegation' | 'between-delegations';

/**
 * Supervisor delegates three times to `helperAgent`; the last delegation asks
 * for `helperAgent-1` via `contextFromRefs`. The run suspends for approval
 * either inside the second delegation (the helper's own tool) or between the
 * delegations (a supervisor tool). Both mock models answer from their prompt,
 * so they behave the same before and after the resume.
 */
function buildSupervisor(suspension: Suspension, delegation: Record<string, unknown>) {
  const helperPrompts: string[] = [];
  const supervisorPrompts: Array<any[]> = [];
  const betweenDelegations = suspension === 'between-delegations';

  const approvalTool = createTool({
    id: 'approvalTool',
    description: 'Requires approval',
    inputSchema: z.object({ action: z.string() }),
    requireApproval: true,
    execute: async ({ action }) => ({ ok: true, action }),
  });

  const helperModel = new MockLanguageModelV2({
    doStream: async ({ prompt }) => {
      const text = JSON.stringify(prompt);
      helperPrompts.push(text);
      if (text.includes('task-two') && !text.includes('"ok":true')) {
        return respond(toolCallStream('helper-call', 'approvalTool', { action: 'x' }));
      }
      if (text.includes('task-two')) return respond(textStream('SECOND_RESULT'));
      if (text.includes('task-three')) return respond(textStream('THIRD_RESULT'));
      return respond(textStream('FIRST_RESULT'));
    },
  });

  const delegateThird = () =>
    respond(
      toolCallStream('call-3', 'agent-helperAgent', { prompt: 'task-three', contextFromRefs: ['helperAgent-1'] }),
    );
  const supervisorModel = new MockLanguageModelV2({
    doStream: async ({ prompt }) => {
      supervisorPrompts.push(prompt as any[]);
      const text = JSON.stringify(prompt);
      if (!text.includes('FIRST_RESULT')) {
        return respond(toolCallStream('call-1', 'agent-helperAgent', { prompt: 'task-one' }));
      }
      if (betweenDelegations) {
        if (!text.includes('GATE_OK')) return respond(toolCallStream('call-gate', 'gate', {}));
        if (!text.includes('THIRD_RESULT')) return delegateThird();
        return respond(textStream('Done'));
      }
      if (!text.includes('SECOND_RESULT')) {
        return respond(toolCallStream('call-2', 'agent-helperAgent', { prompt: 'task-two' }));
      }
      if (!text.includes('THIRD_RESULT')) return delegateThird();
      return respond(textStream('Done'));
    },
  });

  const helperAgent = new Agent({
    id: 'helperAgent',
    name: 'helperAgent',
    description: 'Helps',
    instructions: 'Help.',
    model: helperModel as LanguageModelV2,
    tools: { approvalTool },
  });
  const memory = new MockMemory();
  const supervisor = new Agent({
    id: 'supervisor',
    name: 'supervisor',
    instructions: 'Delegate.',
    model: supervisorModel as LanguageModelV2,
    agents: { helperAgent },
    tools: betweenDelegations
      ? {
          gate: createTool({
            id: 'gate',
            description: 'Requires approval',
            inputSchema: z.object({}),
            requireApproval: true,
            execute: async () => 'GATE_OK',
          }),
        }
      : {},
    memory,
    defaultOptions: { delegation: { enableResultReferences: true, ...delegation } },
  });

  return { supervisor, memory, helperPrompts, supervisorPrompts };
}

/** What the supervisor's model saw for each tool result, in order. */
function toolResultTexts(prompt: any[]): string[] {
  return prompt
    .filter(message => message.role === 'tool')
    .flatMap(message => message.content)
    .map(part => (typeof part.output?.value === 'string' ? part.output.value : JSON.stringify(part.output?.value)));
}

describe('delegation result references across suspend/resume (#32315)', () => {
  let pubsub: EventEmitterPubSub;

  beforeEach(() => {
    pubsub = new EventEmitterPubSub();
  });

  afterEach(async () => {
    globalRunRegistry.clear();
    await pubsub.close();
  });

  async function runThroughApproval(
    createAgent: (agent: Agent<any, any, any>) => any,
    suspension: Suspension,
    delegation: Record<string, unknown> = {},
  ) {
    const built = buildSupervisor(suspension, delegation);
    const agent = createAgent(built.supervisor);
    new Mastra({ agents: { agent }, storage: new InMemoryStore(), logger: false });
    const memory = { thread: `refs-${suspension}`, resource: 'refs-resource' };

    const first = await agent.stream('go', { memory, maxSteps: 10 });
    for await (const chunk of first.fullStream) {
      if (chunk.type === 'tool-call-approval') break;
    }

    const pending: any = await vi.waitFor(async () => {
      const { messages } = await built.memory.recall({ threadId: memory.thread, resourceId: memory.resource });
      const withApproval: any = [...messages]
        .reverse()
        .find((message: any) => message.content?.metadata?.pendingToolApprovals);
      expect(withApproval).toBeDefined();
      return Object.values(withApproval.content.metadata.pendingToolApprovals)[0];
    });

    const resumed = await agent.approveToolCall({ runId: pending.runId, toolCallId: pending.toolCallId, memory });
    const resumedTypes: string[] = [];
    for await (const chunk of resumed.fullStream) resumedTypes.push(chunk.type);
    expect(resumedTypes).toContain('finish');

    const thirdHelperPrompt = built.helperPrompts.filter(prompt => prompt.includes('task-three')).at(-1);
    return {
      toolResults: toolResultTexts(built.supervisorPrompts.at(-1)!),
      thirdHelperPrompt: thirdHelperPrompt ?? '',
    };
  }

  const engines = [
    ['DurableAgent', (agent: Agent<any, any, any>) => createDurableAgent({ agent, pubsub })],
    ['EventedAgent', (agent: Agent<any, any, any>) => createEventedAgent({ agent })],
    ['Agent', (agent: Agent<any, any, any>) => agent],
  ] as const;

  it.each(engines)(
    '%s resolves a ref minted before a suspend between delegations and continues numbering',
    async (_engine, createAgent) => {
      const { toolResults, thirdHelperPrompt } = await runThroughApproval(createAgent, 'between-delegations');

      expect(toolResults).toEqual([
        'FIRST_RESULT\n\n[ref: helperAgent-1]',
        'GATE_OK',
        'THIRD_RESULT\n\n[ref: helperAgent-2]',
      ]);
      expect(thirdHelperPrompt).toContain('FIRST_RESULT');
    },
    30000,
  );

  it.each(engines)(
    '%s keeps refs pointing at their own result when a delegation suspends',
    async (_engine, createAgent) => {
      const { toolResults, thirdHelperPrompt } = await runThroughApproval(createAgent, 'inside-delegation');

      expect(toolResults).toEqual([
        'FIRST_RESULT\n\n[ref: helperAgent-1]',
        'SECOND_RESULT\n\n[ref: helperAgent-2]',
        'THIRD_RESULT\n\n[ref: helperAgent-3]',
      ]);
      expect(thirdHelperPrompt).toContain('FIRST_RESULT');
      expect(thirdHelperPrompt).not.toContain('SECOND_RESULT');
    },
    30000,
  );

  it('restores refs when full sub-agent results are passed to the supervisor', async () => {
    const { toolResults, thirdHelperPrompt } = await runThroughApproval(
      agent => createDurableAgent({ agent, pubsub }),
      'between-delegations',
      { includeSubAgentToolResultsInModelContext: true },
    );

    expect(toolResults[2]).toContain('"ref":"helperAgent-2"');
    expect(thirdHelperPrompt).toContain('FIRST_RESULT');
  }, 30000);

  it.each(engines)(
    '%s resolves a ref from an earlier turn in the same memory thread',
    async (_engine, createAgent) => {
      const helperPrompts: string[] = [];
      const supervisorPrompts: Array<any[]> = [];
      const helperAgent = new Agent({
        id: 'helperAgent',
        name: 'helperAgent',
        description: 'Helps',
        instructions: 'Help.',
        model: new MockLanguageModelV2({
          doStream: async ({ prompt }) => {
            const text = JSON.stringify(prompt);
            helperPrompts.push(text);
            return respond(textStream(text.includes('task-two') ? 'SECOND_RESULT' : 'FIRST_RESULT'));
          },
        }) as LanguageModelV2,
      });
      const supervisorModel = new MockLanguageModelV2({
        doStream: async ({ prompt }) => {
          supervisorPrompts.push(prompt as any[]);
          const text = JSON.stringify(prompt);
          if (!text.includes('FIRST_RESULT')) {
            return respond(toolCallStream('call-1', 'agent-helperAgent', { prompt: 'task-one' }));
          }
          if (text.includes('turn-two') && !text.includes('SECOND_RESULT')) {
            return respond(
              toolCallStream('call-2', 'agent-helperAgent', { prompt: 'task-two', contextFromRefs: ['helperAgent-1'] }),
            );
          }
          return respond(textStream('Done'));
        },
      });
      const supervisor = new Agent({
        id: 'supervisor',
        name: 'supervisor',
        instructions: 'Delegate.',
        model: supervisorModel as LanguageModelV2,
        agents: { helperAgent },
        memory: new MockMemory(),
        defaultOptions: { delegation: { enableResultReferences: true } },
      });
      const agent = createAgent(supervisor);
      new Mastra({ agents: { agent }, storage: new InMemoryStore(), logger: false });
      const memory = { thread: 'refs-later-turn', resource: 'refs-resource' };

      let turnTwoStart = 0;
      for (const message of ['turn-one', 'turn-two']) {
        if (message === 'turn-two') turnTwoStart = supervisorPrompts.length;
        const stream = await agent.stream(message, { memory, maxSteps: 10 });
        for await (const _chunk of stream.fullStream) {
          // drain
        }
      }

      expect(JSON.stringify(supervisorPrompts[turnTwoStart])).toContain('FIRST_RESULT');
      expect(helperPrompts.filter(prompt => prompt.includes('task-one'))).toHaveLength(1);

      expect(toolResultTexts(supervisorPrompts.at(-1)!)).toEqual([
        'FIRST_RESULT\n\n[ref: helperAgent-1]',
        'SECOND_RESULT\n\n[ref: helperAgent-2]',
      ]);
      expect(helperPrompts.filter(prompt => prompt.includes('task-two')).at(-1)).toContain('FIRST_RESULT');
    },
    30000,
  );
});
