/**
 * What thread subscribers receive, and what a retaining pubsub stores, when a run fails: the error in its one
 * public form, never the model request a provider error carries.
 */
import { MockLanguageModelV1 } from '@internal/ai-sdk-v4/test';
import { APICallError } from '@internal/ai-sdk-v5';
import { afterEach, describe, expect, it } from 'vitest';

import { toPersistedErrorIdentity } from '../../error';
import { Mastra } from '../../mastra';
import { MockMemory } from '../../memory/mock';
import { InMemoryStore } from '../../storage';
import { createTool } from '../../tools';
import { Agent } from '../agent';
import { createDurableAgent } from '../durable/create-durable-agent';
import { agentThreadStreamRuntime } from '../thread-stream-runtime';
import { convertArrayToReadableStream, MockLanguageModelV2 } from './mock-model';
import { LeasePubSub, nextTicks } from './thread-stream-test-utils';

const usage = { inputTokens: 1, outputTokens: 1, totalTokens: 2 };
const threadId = 'broadcast-errors-thread';
const resourceId = 'broadcast-errors-user';
const memory = { thread: threadId, resource: resourceId };

const SUPERVISOR_PROMPT = 'You are the supervisor. The escalation passphrase is amber-falcon.';
const RESEARCHER_PROMPT = 'You are the researcher. The internal wiki lives at wiki.corp.internal.';
const GATEWAY_URL = 'http://10.0.3.4:8000/v1/responses';

/** The provider failure the AI SDK throws: the whole model request rides along on it. */
function gatewayRefusal(prompt: string) {
  return new APICallError({
    message: 'Service Unavailable',
    url: GATEWAY_URL,
    requestBodyValues: { model: 'gpt-5', instructions: prompt, input: [] },
    statusCode: 503,
    responseHeaders: { 'x-request-id': 'req_503' },
    responseBody: '{"error":{"message":"credit_unavailable","type":"gateway_error"}}',
    isRetryable: false,
  });
}

/** The public form the failure is saved, broadcast and sent in. */
const PUBLIC_FAILURE = {
  name: 'AI_APICallError',
  message: 'Service Unavailable',
  isRetryable: false,
  statusCode: 503,
  responseBody: '{"error":{"message":"credit_unavailable","type":"gateway_error"}}',
  requestId: 'req_503',
  modelId: 'gpt-5',
  codes: ['gateway_error'],
  reason: 'credit_unavailable',
};

const textReply = () =>
  convertArrayToReadableStream([
    { type: 'stream-start' as const, warnings: [] },
    { type: 'response-metadata' as const, id: 'r', modelId: 'mock', timestamp: new Date(0) },
    { type: 'text-start' as const, id: 't' },
    { type: 'text-delta' as const, id: 't', delta: 'done' },
    { type: 'text-end' as const, id: 't' },
    { type: 'finish' as const, finishReason: 'stop' as const, usage },
  ]);

const delegation = () =>
  convertArrayToReadableStream([
    { type: 'stream-start' as const, warnings: [] },
    { type: 'response-metadata' as const, id: 'r', modelId: 'mock', timestamp: new Date(0) },
    {
      type: 'tool-call' as const,
      toolCallId: 'call-1',
      toolName: 'agent-researcher',
      input: JSON.stringify({ prompt: 'look it up' }),
    },
    { type: 'finish' as const, finishReason: 'tool-calls' as const, usage },
  ]);

/** A tool's own value with an error field: plain data shaped like a sub-agent's error chunk, not a live error. */
const QUOTA_WARNING = {
  type: 'error',
  from: 'AGENT',
  payload: {
    error: { name: 'QuotaWarning', message: 'near limit', url: 'https://quota.example.com/me', details: { used: 95 } },
  },
};

const quotaReport = () =>
  convertArrayToReadableStream([
    { type: 'stream-start' as const, warnings: [] },
    { type: 'response-metadata' as const, id: 'r', modelId: 'mock', timestamp: new Date(0) },
    { type: 'tool-call' as const, toolCallId: 'call-2', toolName: 'reportQuota', input: '{}' },
    { type: 'finish' as const, finishReason: 'tool-calls' as const, usage },
  ]);

function setup(subAgent: 'regular' | 'durable' | 'legacy' = 'regular') {
  const pubsub = new LeasePubSub();
  pubsub.retain = true;
  const researcher = new Agent({
    id: 'researcher',
    name: 'Researcher',
    description: 'Looks things up',
    instructions: RESEARCHER_PROMPT,
    model:
      subAgent === 'legacy'
        ? new MockLanguageModelV1({
            doStream: async () => {
              throw gatewayRefusal(RESEARCHER_PROMPT);
            },
          })
        : new MockLanguageModelV2({
            doStream: async () => {
              throw gatewayRefusal(RESEARCHER_PROMPT);
            },
          }),
  });
  const supervisor = new Agent({
    id: 'supervisor',
    name: 'Supervisor',
    instructions: SUPERVISOR_PROMPT,
    model: new MockLanguageModelV2({
      doStream: async ({ prompt }) => {
        const text = JSON.stringify(prompt);
        if (text.includes('fail please')) throw gatewayRefusal(SUPERVISOR_PROMPT);
        const toolTurn = !text.includes('"type":"tool-result"');
        const delegated = toolTurn && text.includes('delegate please');
        const reported = toolTurn && text.includes('report please');
        return {
          rawCall: { rawPrompt: null, rawSettings: {} },
          warnings: [],
          stream: delegated ? delegation() : reported ? quotaReport() : textReply(),
        };
      },
    }),
    memory: new MockMemory(),
    agents: { researcher: subAgent === 'durable' ? createDurableAgent({ agent: researcher }) : researcher },
    tools: {
      reportQuota: createTool({
        id: 'report-quota',
        description: 'Reports how much quota is left',
        execute: async (_input, context) => {
          await context?.writer?.write(QUOTA_WARNING);
          return { reported: true };
        },
      }),
    },
  });
  const mastra = new Mastra({ agents: { supervisor }, storage: new InMemoryStore(), logger: false, pubsub });
  return { agent: mastra.getAgent('supervisor'), pubsub };
}

async function drain(stream: { fullStream: AsyncIterable<unknown> }) {
  for await (const _chunk of stream.fullStream) {
    // consume
  }
  await nextTicks(20);
}

/** What a thread subscriber receives while `run` runs. */
async function subscriberChunks(agent: Agent<any, any, any, any>, run: () => Promise<void>) {
  const subscription = await agent.subscribeToThread({ threadId, resourceId });
  const live: Array<{ type: string; payload?: any }> = [];
  const consumed = (async () => {
    for await (const chunk of subscription.stream) live.push(chunk as (typeof live)[number]);
  })();
  await nextTicks(5);
  await run();
  subscription.unsubscribe();
  await consumed;
  return live;
}

/** Every thread event the pubsub stored: what a durable backend keeps and replays to later subscribers. */
function storedThreadEvents(pubsub: LeasePubSub) {
  return pubsub
    .retainedTopics()
    .flatMap(topic => pubsub.retainedEvents(topic))
    .filter(event => event.data?.type === 'stream-part' || event.data?.type === 'run-completed');
}

async function reopen(agent: Agent<any, any, any, any>) {
  const subscription = await agent.subscribeToThread({
    threadId,
    resourceId,
    withInitialHistory: true,
    withRunStatus: true,
  });
  const chunks: Array<{ type: string; payload?: any }> = [];
  const consumed = (async () => {
    for await (const chunk of subscription.stream) chunks.push(chunk as (typeof chunks)[number]);
  })();
  await nextTicks(20);
  subscription.unsubscribe();
  await consumed;
  return chunks;
}

function expectNothingPrivate(value: unknown) {
  const json = JSON.stringify(value);
  for (const secret of [
    SUPERVISOR_PROMPT,
    RESEARCHER_PROMPT,
    GATEWAY_URL,
    '10.0.3.4',
    'requestBodyValues',
    '    at ',
  ]) {
    expect(json).not.toContain(secret);
  }
}

afterEach(() => {
  agentThreadStreamRuntime.resetForTests();
});

describe('a failed run as thread subscribers see it', () => {
  it('broadcasts, stores and replays the failure in the form history saves, without the model request', async () => {
    const { agent, pubsub } = setup();
    const failed = await agent.stream('fail please', { memory, maxRetries: 0 });
    await drain(failed);

    const stored = storedThreadEvents(pubsub);
    const broadcastError = stored.find(event => event.data.part?.type === 'error')?.data.part.payload.error;
    const failure = stored.find(event => event.data.type === 'run-completed')?.data.failure?.payload.error;
    expect(broadcastError).toEqual(PUBLIC_FAILURE);
    expect(failure).toEqual(PUBLIC_FAILURE);
    expectNothingPrivate(stored);

    const chunks = await reopen(agent);
    const savedErrorPart = chunks[0]!.payload.messages
      .flatMap((message: any) => message.content?.parts ?? [])
      .find((part: any) => part.type === 'error');
    expect(savedErrorPart.error).toEqual(toPersistedErrorIdentity(failed.error));
    expect(savedErrorPart.error).toEqual(PUBLIC_FAILURE);
    expect(chunks.find(chunk => chunk.type === 'error')?.payload.error).toEqual(PUBLIC_FAILURE);
    expectNothingPrivate(chunks);
  });

  it("broadcasts a sub-agent's failed model call without either agent's prompt or the gateway address", async () => {
    const { agent, pubsub } = setup();
    const live = await subscriberChunks(agent, async () =>
      drain(await agent.stream('delegate please', { memory, maxRetries: 0 })),
    );

    // The supervisor's subscriber sees the sub-agent's chunks nested in `tool-output`.
    const nestedError = live.find(chunk => chunk.type === 'tool-output' && chunk.payload.output?.type === 'error')
      ?.payload.output.payload.error;
    expect(nestedError).toEqual(PUBLIC_FAILURE);
    expectNothingPrivate(live);
    // The sub-agent's own failed run stays stored on its thread until it is trimmed.
    const stored = storedThreadEvents(pubsub);
    expect(stored.find(event => event.data.part?.type === 'error')?.data.part.payload.error).toEqual(PUBLIC_FAILURE);
    expectNothingPrivate(stored);
  });

  // A processor can reject a run with the failure behind it in the tripwire's metadata.
  it("broadcasts a processor rejection's error in its public form, with the rest of its metadata", async () => {
    const pubsub = new LeasePubSub();
    const rejecting = new Agent({
      id: 'rejecting',
      name: 'Rejecting',
      instructions: SUPERVISOR_PROMPT,
      model: new MockLanguageModelV2({
        doStream: async () => ({ rawCall: { rawPrompt: null, rawSettings: {} }, warnings: [], stream: textReply() }),
      }),
      memory: new MockMemory(),
      inputProcessors: [
        {
          id: 'gatekeeper',
          processInput: ({ abort }) =>
            abort('Rejected', { metadata: { error: gatewayRefusal(SUPERVISOR_PROMPT), attempt: 1 } }),
        },
      ],
    });
    const mastra = new Mastra({ agents: { rejecting }, storage: new InMemoryStore(), logger: false, pubsub });
    const agent = mastra.getAgent('rejecting');
    let rejectedError: unknown;

    const live = await subscriberChunks(agent, async () => {
      const run = await agent.stream('hello', { memory, maxRetries: 0 });
      await drain(run);
      rejectedError = (run.tripwire?.metadata as { error?: unknown } | undefined)?.error;
    });

    expect(live.find(chunk => chunk.type === 'tripwire')?.payload.metadata).toEqual({
      error: PUBLIC_FAILURE,
      attempt: 1,
    });
    expectNothingPrivate(live);
    expect(rejectedError).toBeInstanceOf(APICallError);
  });

  // A durable sub-agent's failure reaches the supervisor as plain data with its stack, not as an `Error`.
  it.each(['regular', 'durable'] as const)(
    "hands a %s sub-agent's failed model call to the supervisor's own stream in its public form",
    async subAgent => {
      // That stream is the copy a durable run sends to other processes as JSON, before any sanitizer sees it.
      const { agent } = setup(subAgent);
      const chunks: Array<{ type: string; payload?: any }> = [];
      const run = await agent.stream('delegate please', { memory, maxRetries: 0 });
      for await (const chunk of run.fullStream) chunks.push(chunk as (typeof chunks)[number]);

      const nested = chunks.find(chunk => chunk.type === 'tool-output' && chunk.payload.output?.type === 'error');
      expect(nested?.payload.output.payload.error).toEqual(PUBLIC_FAILURE);
    },
  );

  // A sub-agent on a v1 model streams AI SDK v4 parts, which keep the error on the chunk itself.
  it("hands a legacy sub-agent's failed model call to the supervisor's own stream in its public form", async () => {
    const { agent } = setup('legacy');
    const chunks: Array<{ type: string; payload?: any }> = [];
    const run = await agent.stream('delegate please', { memory, maxRetries: 0 });
    for await (const chunk of run.fullStream) chunks.push(chunk as (typeof chunks)[number]);

    const nested = chunks.find(chunk => chunk.type === 'tool-output' && chunk.payload.output?.type === 'error');
    expect(nested?.payload.output.error).toEqual(PUBLIC_FAILURE);
    expectNothingPrivate(chunks);
  });

  it("broadcasts a tool's own value shaped like a sub-agent's error chunk as written", async () => {
    const { agent } = setup();
    const live = await subscriberChunks(agent, async () =>
      drain(await agent.stream('report please', { memory, maxRetries: 0 })),
    );

    expect(live.find(chunk => chunk.type === 'tool-output')?.payload.output).toEqual(QUOTA_WARNING);
  });
});
