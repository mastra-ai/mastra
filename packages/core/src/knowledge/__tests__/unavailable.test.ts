import { MockLanguageModelV2, convertArrayToReadableStream } from '@internal/ai-sdk-v5/test';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { Agent } from '../../agent';
import { createDurableAgent } from '../../agent/durable/create-durable-agent';
import { EventEmitterPubSub } from '../../events/event-emitter';
import { Mastra } from '../../mastra';
import { MockMemory } from '../../memory/mock';
import { RequestContext } from '../../request-context';
import { InMemoryStore } from '../../storage';
import { MockStore } from '../../storage/mock';
import { createTool } from '../../tools';
import { Knowledge, knowledgeMemoryScopes } from '../index';

const usage = { inputTokens: 1, outputTokens: 1, totalTokens: 2 };
const options = { memory: { thread: 'thread', resource: 'reader' } };
const http = (status: number) =>
  Object.assign(new Error('Bearer private-value'), { status, headers: { authorization: 'private-value' } });

async function setup({
  approval = false,
  callKnowledge = false,
  memory = true,
  key,
  policy = 'continue',
}: {
  callKnowledge?: boolean;
  memory?: boolean;
  approval?: boolean;
  key?: string;
  policy?: 'throw' | 'continue';
} = {}) {
  const storage = new InMemoryStore();
  const knowledge = new Knowledge({ storage, scopes: knowledgeMemoryScopes(), tools: true, pinnedContext: true });
  const read = vi.spyOn((await storage.getStore('knowledge'))!, 'getScopeDeclarations');
  const pins = vi.spyOn(knowledge, '__deliveredPins');
  const requests: { prompt: string; tools: string[] }[] = [];
  const model = new MockLanguageModelV2({
    doGenerate: async ({ prompt, tools }) => {
      requests.push({ prompt: JSON.stringify(prompt), tools: tools?.map(t => t.name) ?? [] });
      return { content: [{ type: 'text', text: 'done' }], finishReason: 'stop', usage, warnings: [] };
    },
    doStream: async ({ prompt, tools }) => {
      requests.push({ prompt: JSON.stringify(prompt), tools: tools?.map(t => t.name) ?? [] });
      const ask = (approval || callKnowledge) && requests.length === 1;
      return {
        stream: convertArrayToReadableStream([
          { type: 'stream-start', warnings: [] },
          ...(ask
            ? [
                {
                  type: 'tool-call',
                  toolCallId: 'call-1',
                  toolName: callKnowledge ? 'knowledge_list' : 'confirm',
                  input: '{}',
                },
              ]
            : [
                { type: 'text-start', id: 'text' },
                { type: 'text-delta', id: 'text', delta: 'done' },
                { type: 'text-end', id: 'text' },
              ]),
          { type: 'finish', finishReason: ask ? 'tool-calls' : 'stop', usage },
        ]),
      };
    },
  });
  const agent = new Agent({
    id: 'reader',
    name: 'reader',
    instructions: 'Help.',
    model,
    tools: {
      confirm: createTool({
        id: 'confirm',
        description: 'Confirm',
        inputSchema: z.object({}),
        requireApproval: true,
        execute: async () => 'ok',
      }),
    },
    knowledge: { source: key ?? knowledge, onScopeReadError: policy },
    memory: memory ? new MockMemory() : undefined,
    scopes: ['org:acme'],
  });
  if (key) new Mastra({ agents: { reader: agent }, knowledge: { company: knowledge }, logger: false });
  return { agent, model, requests, knowledge, read, pins };
}

function unavailable(request: { prompt: string; tools: string[] }) {
  expect(request.tools).toEqual(['confirm']);
  expect(request.prompt).toContain('Knowledge is unavailable for this run');
  expect(request.prompt).not.toMatch(/org:acme|private-value|Answer in French/);
}

describe('Knowledge scope read policy', () => {
  afterEach(() => vi.restoreAllMocks());
  it.each([401, 403, 408, 429, 500, 503])('continues without access on HTTP %i and retries next run', async status => {
    const { agent, requests, read, pins } = await setup();
    const log = vi.spyOn(agent.__getLogger(), 'error');
    read.mockRejectedValueOnce(http(status));
    const requestContext = new RequestContext();
    expect((await agent.generate('hello', { ...options, requestContext })).text).toBe('done');
    unavailable(requests[0]!);
    expect(pins).not.toHaveBeenCalled();
    expect(JSON.stringify(log.mock.calls)).toContain(String(status));
    expect(JSON.stringify(log.mock.calls)).not.toContain('private-value');
    await agent.generate('again', { ...options, requestContext });
    expect(requests[1]!.tools).toContain('knowledge_read');
    expect(requests[1]!.prompt).toContain('org:acme');
    expect(requests[1]!.prompt).not.toContain('Knowledge is unavailable');
  });
  it.each([
    new DOMException('timeout', 'TimeoutError'),
    new TypeError('fetch failed', { cause: Object.assign(new Error(), { code: 'ECONNRESET' }) }),
  ])('streams without registered Knowledge on %s', async error => {
    const { agent, read, requests } = await setup({ key: 'company' });
    read.mockRejectedValueOnce(error);
    const output = await agent.stream('hello', options);
    await output.consumeStream();
    expect(await output.text).toBe('done');
    unavailable(requests[0]!);
  });
  it.each([http(400), http(404), new TypeError('implementation error'), new DOMException('cancelled', 'AbortError')])(
    'does not mask %s',
    async error => {
      const { agent, read, requests } = await setup();
      read.mockRejectedValueOnce(error);
      await expect(agent.generate('hello', options)).rejects.toThrow(error.message);
      expect(requests).toHaveLength(0);
    },
  );
  it('does not execute a Knowledge call from the model after a failed read', async () => {
    const { agent, read, requests, knowledge } = await setup({ callKnowledge: true });
    const persona = vi.spyOn(knowledge, '__needsAgentPersona');
    read.mockRejectedValueOnce(http(401));
    const output = await agent.stream('hello', options);
    await output.consumeStream();
    unavailable(requests[0]!);
    expect(persona).not.toHaveBeenCalled();
    expect(read).toHaveBeenCalledTimes(1);
  });
  it('removes Knowledge tools even without a Memory thread', async () => {
    const { agent, requests, read } = await setup({ memory: false });
    read.mockRejectedValueOnce(http(403));
    await agent.generate('hello');
    unavailable(requests[0]!);
  });
  it('drops earlier scopes and pins if reading held scopes fails on the next turn', async () => {
    const { agent, knowledge, requests, pins } = await setup();
    pins.mockResolvedValue([{ id: 'rule', text: 'Answer in French.' }]);
    await agent.generate('first', options);
    expect(requests[0]!.prompt).toContain('Answer in French.');
    pins.mockClear();
    vi.spyOn(knowledge, '__heldScopes').mockRejectedValueOnce(http(503));
    await agent.generate('again', options);
    unavailable(requests[1]!);
    expect(pins).not.toHaveBeenCalled();
  });
  it('still fails when the pin read itself fails', async () => {
    const { agent, pins } = await setup();
    pins.mockRejectedValueOnce(http(503));
    await expect(agent.generate('hello', options)).rejects.toThrow('private-value');
  });
  it('keeps an explicit throw policy strict', async () => {
    const { agent, read } = await setup({ policy: 'throw' });
    read.mockRejectedValueOnce(http(401));
    await expect(agent.generate('hello', options)).rejects.toThrow('private-value');
  });
  it('rejects an unknown registered key', async () => {
    const { agent } = await setup({ key: 'missing' });
    await expect(agent.generate('hello', options)).rejects.toThrow(/Knowledge with key missing not found/);
  });
  it('stops a resumed run if a later scope read fails', async () => {
    const { agent, knowledge, requests } = await setup({ approval: true });
    new Mastra({ agents: { reader: agent }, storage: new MockStore(), logger: false });
    const initial = await agent.stream('please confirm', options);
    await initial.consumeStream();
    expect(requests[0]!.tools).toContain('knowledge_read');
    vi.spyOn(knowledge, '__heldScopes').mockRejectedValueOnce(http(503));
    const resumed = await agent.approveToolCall({ runId: initial.runId, toolCallId: 'call-1' });
    await resumed.consumeStream();
    expect(resumed.error?.message).toContain('private-value');
    expect(requests).toHaveLength(1);
  });
  it('does not force a removed Knowledge tool', async () => {
    const { agent, model, read } = await setup();
    read.mockRejectedValueOnce(http(503));
    await agent.generate('hello', { ...options, toolChoice: { type: 'tool', toolName: 'knowledge_list' } });
    expect(model.doGenerateCalls[0]!.toolChoice).toEqual({ type: 'auto' });
  });
  it.each(['plain', 'durable'])('keeps Knowledge disabled across %s approval resume', async engine => {
    const { agent, read, requests, pins } = await setup({ approval: true });
    const pubsub = new EventEmitterPubSub();
    const durable = engine === 'durable' ? createDurableAgent({ agent, pubsub }) : undefined;
    new Mastra({ agents: { reader: durable ?? agent }, storage: new MockStore(), logger: false });
    try {
      read.mockRejectedValueOnce(http(401));
      let parked = false;
      const initial = await (durable ?? agent).stream('please confirm', {
        ...options,
        onSuspended: () => {
          parked = true;
        },
      });
      if (durable) await vi.waitFor(() => expect(parked).toBe(true));
      else
        for await (const chunk of initial.fullStream) {
          if (chunk.type === 'tool-call-approval') parked = true;
        }
      expect(parked).toBe(true);
      const resumed = durable
        ? (await durable.resume(initial.runId, { approved: true })).output
        : await agent.approveToolCall({ runId: initial.runId, toolCallId: 'call-1' });
      await resumed.consumeStream();
      expect(requests).toHaveLength(2);
      requests.forEach(unavailable);
      expect(pins).not.toHaveBeenCalled();
    } finally {
      await pubsub.close();
    }
  });
});
