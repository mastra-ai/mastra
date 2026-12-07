/**
 * A tool reads the run's conversation: `getMessages` returns what memory recalled, the input
 * and the run's responses so far, its own call included, and a sub-agent gets the conversation
 * the model saw when it delegated. On the evented engine the worker that runs a tool step is
 * often not the one that ran the model step that called it. Here an `api` instance starts the
 * run and runs no steps, and workers share its storage, pubsub and cache, like a server with a
 * worker deployment.
 */
import type { LanguageModelV2, LanguageModelV2Prompt, LanguageModelV2StreamPart } from '@ai-sdk/provider-v5';
import type { ModelMessage } from '@internal/ai-sdk-v5';
import { MockLanguageModelV2, convertArrayToReadableStream } from '@internal/ai-sdk-v5/test';
import { afterEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { InMemoryServerCache } from '../../../cache';
import { EventEmitterPubSub } from '../../../events/event-emitter';
import { Mastra } from '../../../mastra';
import type { MastraDBMessage } from '../../../memory';
import { MockMemory } from '../../../memory/mock';
import { InMemoryStore } from '../../../storage';
import { createTool } from '../../../tools';
import { Agent } from '../../agent';

const THREAD = 'conversation';
const RESOURCE = 'user';
const usage = { inputTokens: 1, outputTokens: 1, totalTokens: 2 };

/** A real broker sends events as JSON; `EventEmitterPubSub` alone would share objects between instances. */
class SerializingPubSub extends EventEmitterPubSub {
  async publish(topic: string, event: Parameters<EventEmitterPubSub['publish']>[1]) {
    return super.publish(topic, JSON.parse(JSON.stringify(event)));
  }
}

const text = (delta: string): LanguageModelV2StreamPart[] => [
  { type: 'text-start', id: 't' },
  { type: 'text-delta', id: 't', delta },
  { type: 'text-end', id: 't' },
];
const call = (id: string, toolName: string, input: object = {}): LanguageModelV2StreamPart => ({
  type: 'tool-call',
  toolCallId: id,
  toolName,
  input: JSON.stringify(input),
});

/** Plays `steps[n]` as the turn's step `n`, counted by the tool results since the user's message. */
const scripted = (steps: LanguageModelV2StreamPart[][], onPrompt?: (prompt: LanguageModelV2Prompt) => void) =>
  new MockLanguageModelV2({
    doStream: async ({ prompt }: { prompt: LanguageModelV2Prompt }) => {
      onPrompt?.(prompt);
      const lastUser = prompt.map(message => message.role).lastIndexOf('user');
      const parts = steps[prompt.slice(lastUser).filter(message => message.role === 'tool').length]!;
      return {
        stream: convertArrayToReadableStream<LanguageModelV2StreamPart>([
          { type: 'stream-start', warnings: [] },
          ...parts,
          {
            type: 'finish',
            finishReason: parts.some(part => part.type === 'tool-call') ? 'tool-calls' : 'stop',
            usage,
          },
        ]),
        rawCall: { rawPrompt: null, rawSettings: {} },
      };
    },
  }) as unknown as LanguageModelV2;

/** Reads twice, asks the helper, then answers. */
const steps = [
  [...text('Let me look.'), call('call-1', 'read_conversation')],
  [...text('Let me ask.'), call('call-2', 'read_conversation')],
  [call('call-3', 'agent-helper', { prompt: 'Who is the user?' })],
  text('You are Ada.'),
];

/** One line per message: its role, then its text and tool calls. */
const view = (messages: readonly MastraDBMessage[]) =>
  messages.map(message => {
    const parts = (message.content.parts ?? []).flatMap(part =>
      part.type === 'text'
        ? [part.text]
        : part.type === 'tool-invocation'
          ? [`${part.toolInvocation.toolName}(${part.toolInvocation.toolCallId})`]
          : [],
    );
    return `${message.role}: ${parts.join(' ')}`;
  });

/** The sub-agent's prompt without its system messages, one line per message. */
const viewPrompt = (prompt: LanguageModelV2Prompt) =>
  prompt.flatMap(message =>
    message.role === 'system'
      ? []
      : [`${message.role}: ${message.content.flatMap(part => (part.type === 'text' ? [part.text] : [])).join(' ')}`],
  );

/** A tool hook's model messages, one line per message. */
const viewModel = (messages: readonly ModelMessage[]) =>
  messages.map(
    message =>
      `${message.role}: ${
        typeof message.content === 'string'
          ? message.content
          : message.content.flatMap(part => (part.type === 'text' ? [part.text] : [])).join(' ')
      }`,
  );

const earlierTurn = (): MastraDBMessage[] =>
  (
    [
      ['user', 'My name is Ada.'],
      ['assistant', 'Nice to meet you, Ada.'],
    ] as const
  ).map(([role, text], i) => ({
    id: `earlier-${i}`,
    role,
    threadId: THREAD,
    resourceId: RESOURCE,
    createdAt: new Date(Date.UTC(2026, 0, 1, 0, 0, i)),
    content: { format: 2, parts: [{ type: 'text', text }] },
  }));

/** What the default engine shows, which the evented engine must match. */
const earlier = ['user: My name is Ada.', 'assistant: Nice to meet you, Ada.', 'user: Who am I?'];
const reads = [
  [...earlier, 'assistant: Let me look. read_conversation(call-1)'],
  [...earlier, 'assistant: Let me look. read_conversation(call-1) Let me ask. read_conversation(call-2)'],
];
const input = ['user: Who am I?'];
const helperPrompt = [...earlier, 'assistant: Let me look. Let me ask.', 'user: Who is the user?'];

/**
 * - `default`, `one-process`: one instance starts the run and runs every step.
 * - `two workers`: `api` runs no steps; w1 and w2 take step events in turn, so every model step
 *   lands on w2 and every tool step on w1. w1 runs its first tool step without a copy of the
 *   conversation, and later ones with the copy it kept from an earlier step, which lacks the
 *   call it is running.
 * - `three workers`: in turn again, so w2 runs the first model step and the sub-agent call, which
 *   the third model step, on w3, made.
 */
type Layout = 'default' | 'one-process' | 'two workers' | 'three workers';

describe('a tool reads the conversation', () => {
  const cleanup: Array<() => Promise<unknown>> = [];
  afterEach(async () => {
    for (const fn of cleanup.splice(0).reverse()) await fn();
  });

  async function run(layout: Layout) {
    const storage = new InMemoryStore();
    const pubsub = new SerializingPubSub();
    const cache = new InMemoryServerCache();
    const llm = scripted(steps);
    const memory = new MockMemory({ storage });
    await memory.saveThread({
      thread: { id: THREAD, resourceId: RESOURCE, title: '', createdAt: new Date(0), updatedAt: new Date(0) },
    });
    await memory.saveMessages({ messages: earlierTurn() });

    const modelSteps: string[] = [];
    const tools: Array<{ host: string; input?: string[]; messages?: string[]; prompt?: string[] }> = [];
    const inputs = new Map<string, string[]>();
    const instance = (host: string, options: { workers?: false } = {}) => {
      const helper = new Agent({
        id: 'helper',
        name: 'Helper',
        description: 'Knows who the user is',
        instructions: 'Answer.',
        model: scripted([text('Ada.')], prompt => void tools.push({ host, prompt: viewPrompt(prompt) })),
      });
      const agent = new Agent({
        id: 'reader',
        name: 'Reader',
        instructions: 'Answer from the conversation.',
        model: llm,
        memory: new MockMemory({ storage }),
        agents: { helper },
        inputProcessors: [{ id: 'records-model-step', processInputStep: () => void modelSteps.push(host) }],
        tools: {
          read_conversation: createTool({
            id: 'read_conversation',
            description: 'Read the conversation',
            inputSchema: z.object({}),
            onInputAvailable: ({ toolCallId, messages }) =>
              void inputs.set(`${host}:${toolCallId}`, viewModel(messages)),
            execute: async (_input, context) => {
              const getMessages = context.agent?.getMessages;
              tools.push({
                host,
                input: inputs.get(`${host}:${context.agent?.toolCallId}`),
                messages: getMessages ? view(getMessages()) : undefined,
              });
              return { read: true };
            },
          }),
        },
        ...(layout === 'default' ? {} : { durable: { executionEngine: 'evented' as const } }),
      });
      const mastra = new Mastra({ agents: { reader: agent }, storage, pubsub, cache, logger: false, ...options });
      cleanup.push(() => mastra.shutdown());
      return mastra;
    };

    const workers = { 'two workers': 2, 'three workers': 3 }[layout as string] ?? 0;
    const starter = workers ? instance('api', { workers: false }) : instance('A');
    if (layout === 'one-process') await starter.startWorkers();
    for (let i = 1; i <= workers; i++) await instance(`w${i}`).startWorkers();

    const output = await starter
      .getAgent('reader')
      .stream('Who am I?', { memory: { thread: THREAD, resource: RESOURCE }, maxSteps: steps.length });
    return { text: await output.text, modelSteps, tools };
  }

  /** The tools' reads and the sub-agent's prompt, on the hosts that ran the tool steps. */
  const seen = (...hosts: string[]) => [
    { host: hosts[0], input, messages: reads[0] },
    { host: hosts[1], input, messages: reads[1] },
    { host: hosts[2], prompt: helperPrompt },
  ];

  it('on the default engine', async () => {
    expect(await run('default')).toEqual({
      text: 'You are Ada.',
      modelSteps: ['A', 'A', 'A', 'A'],
      tools: seen('A', 'A', 'A'),
    });
  });

  it('on the evented engine when one process runs every step', async () => {
    expect(await run('one-process')).toEqual({
      text: 'You are Ada.',
      modelSteps: ['A', 'A', 'A', 'A'],
      tools: seen('A', 'A', 'A'),
    });
  });

  it('on a worker that did not run the model step that called it', async () => {
    expect(await run('two workers')).toEqual({
      text: 'You are Ada.',
      modelSteps: ['w2', 'w2', 'w2', 'w2'],
      tools: seen('w1', 'w1', 'w1'),
    });
  });

  it('on a worker that ran an earlier model step but not the one that called it', async () => {
    expect(await run('three workers')).toEqual({
      text: 'You are Ada.',
      modelSteps: ['w2', 'w1', 'w3', 'w2'],
      tools: seen('w1', 'w3', 'w2'),
    });
  });
});
