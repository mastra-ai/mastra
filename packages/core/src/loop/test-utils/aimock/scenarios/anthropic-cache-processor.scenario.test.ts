import { createAnthropic } from '@ai-sdk/anthropic-v5';
import { createAnthropic as createAnthropicV7 } from '@ai-sdk/anthropic-v7';
import { expect, it } from 'vitest';
import { z } from 'zod';
import { AnthropicCacheProcessor } from '../../../../processors';
import { createTool } from '../../../../tools';
import { describeForAllEngines, runLoopScenario, useLoopScenarioAimock } from '../aimock-scenario';
import { SCENARIO_MODEL_ID } from '../types';

/**
 * Story: an agent talking to Anthropic adds AnthropicCacheProcessor so each step reads its instructions and the
 * conversation so far back from the prompt cache. Every request must carry a mark on the end of the system prompt and
 * on the latest message, with the configured TTL, and never more than four marks counting the tools' own. The marks
 * belong to one request only: the next step moves the latest-message mark instead of keeping the old one.
 */

type WireBlock = { type: string; cache_control?: unknown };
type WireBody = {
  system?: WireBlock[];
  messages: Array<{ role: string; content: string | WireBlock[] }>;
  tools?: Array<{ name: string; cache_control?: unknown }>;
};

const countMarks = (body: WireBody) => JSON.stringify(body).split('"cache_control"').length - 1;

describeForAllEngines('AIMock loop scenario: Anthropic cache processor', engine => {
  const getMock = useLoopScenarioAimock();

  it('marks the system prompt and the latest message on every step, within four marks', async () => {
    const llm = getMock();
    // aimock normalizes Anthropic requests to chat format, so capture the raw wire body.
    const sentBodies: WireBody[] = [];
    const model = createAnthropic({
      apiKey: 'test',
      baseURL: `${llm.url.replace(/\/+$/, '')}/v1`,
      fetch: async (url, init) => {
        sentBodies.push(JSON.parse(init!.body as string));
        return fetch(url, init);
      },
    })(SCENARIO_MODEL_ID);
    const lookup = createTool({
      id: 'lookup',
      description: 'Look up a value',
      inputSchema: z.object({ key: z.string() }),
      providerOptions: { anthropic: { cacheControl: { type: 'ephemeral', ttl: '1h' } } },
      execute: async () => ({ value: 42 }),
    });

    const { output } = await runLoopScenario({
      engine,
      llm,
      model,
      prompt: 'What is the value for x?',
      instructions: ['AGENT_RULE: you are a lookup assistant.', 'SECOND_RULE: be brief.'],
      inputProcessors: [new AnthropicCacheProcessor({ ttl: '5m' })],
      tools: { lookup },
      fixtures: llm => {
        llm.on(
          { endpoint: 'chat', hasToolResult: false },
          { toolCalls: [{ name: 'lookup', arguments: '{"key":"x"}' }] },
        );
        llm.on({ endpoint: 'chat', hasToolResult: true }, { content: 'The value is 42.' });
      },
    });

    expect(await output.text).toContain('The value is 42.');
    expect(sentBodies).toHaveLength(2);
    const mark = { type: 'ephemeral', ttl: '5m' };
    for (const body of sentBodies) {
      expect(body.system?.map(block => block.cache_control ?? null)).toEqual([null, mark]);
      const latest = body.messages.at(-1)!.content as WireBlock[];
      expect(latest.at(-1)!.cache_control).toEqual(mark);
      expect(body.tools?.[0]?.cache_control).toEqual({ type: 'ephemeral', ttl: '1h' });
      expect(countMarks(body)).toBeLessThanOrEqual(4);
    }
    // The first step's latest message is the user's; on the second step only the tool result is marked.
    expect(countMarks(sentBodies[0]!)).toBe(3);
    expect(countMarks(sentBodies[1]!)).toBe(3);
  });

  it('adds no mark past four when the caller already marked system messages and turned on automatic caching', async () => {
    const llm = getMock();
    const sentBodies: WireBody[] = [];
    const model = createAnthropicV7({
      apiKey: 'test',
      baseURL: `${llm.url.replace(/\/+$/, '')}/v1`,
      fetch: async (url, init) => {
        sentBodies.push(JSON.parse(init!.body as string));
        return fetch(url, init);
      },
    })(SCENARIO_MODEL_ID);
    const callerMark = { anthropic: { cacheControl: { type: 'ephemeral' as const } } };

    const { output } = await runLoopScenario({
      engine,
      llm,
      model,
      prompt: 'Hello',
      instructions: [
        { role: 'system', content: 'AGENT_RULE: you are a helpful assistant.', providerOptions: callerMark },
        { role: 'system', content: 'SECOND_RULE: be brief.', providerOptions: callerMark },
        { role: 'system', content: 'THIRD_RULE: answer in English.' },
      ],
      inputProcessors: [new AnthropicCacheProcessor()],
      // Request-level automatic caching: the v7 adapter sends it as a top-level breakpoint, outside its own count.
      providerOptions: callerMark,
      fixtures: llm => {
        llm.on({ endpoint: 'chat' }, { content: 'Hi there.' });
      },
    });

    expect(await output.text).toContain('Hi there.');
    expect(sentBodies).toHaveLength(1);
    const [body] = sentBodies as [WireBody & { cache_control?: unknown }];
    expect(body.cache_control).toEqual({ type: 'ephemeral' });
    // Two caller marks + automatic caching leave one breakpoint; it goes on the end of the system prompt.
    // The caller marks have no TTL (5m), and Anthropic rejects a 1h mark after a 5m one, so it is 5m too.
    expect(countMarks(body)).toBe(4);
    expect(body.system?.map(block => block.cache_control ?? null)).toEqual([
      { type: 'ephemeral' },
      { type: 'ephemeral' },
      { type: 'ephemeral', ttl: '5m' },
    ]);
  });

  it('leaves the last block to automatic caching, so its 5m TTL never meets a 1h mark there', async () => {
    const llm = getMock();
    const sentBodies: Array<WireBody & { cache_control?: unknown }> = [];
    const model = createAnthropicV7({
      apiKey: 'test',
      baseURL: `${llm.url.replace(/\/+$/, '')}/v1`,
      fetch: async (url, init) => {
        sentBodies.push(JSON.parse(init!.body as string));
        return fetch(url, init);
      },
    })(SCENARIO_MODEL_ID);

    const { output } = await runLoopScenario({
      engine,
      llm,
      model,
      prompt: 'Hello',
      instructions: ['AGENT_RULE: you are a helpful assistant.'],
      inputProcessors: [new AnthropicCacheProcessor()],
      providerOptions: { anthropic: { cacheControl: { type: 'ephemeral' } } },
      fixtures: llm => {
        llm.on({ endpoint: 'chat' }, { content: 'Hi there.' });
      },
    });

    expect(await output.text).toContain('Hi there.');
    const [body] = sentBodies;
    expect(body!.cache_control).toEqual({ type: 'ephemeral' });
    // Anthropic returns 400 when the last block carries a mark whose TTL differs from automatic caching's.
    const latest = body!.messages.at(-1)!.content as WireBlock[];
    expect(latest.at(-1)!.cache_control).toBeUndefined();
    expect(body!.system?.at(-1)?.cache_control).toEqual({ type: 'ephemeral', ttl: '1h' });
    expect(countMarks(body!)).toBe(2);
  });

  it('still marks the prompt when the step sends only an unmarked tool and four marked tools stay inactive', async () => {
    const llm = getMock();
    const sentBodies: WireBody[] = [];
    const model = createAnthropic({
      apiKey: 'test',
      baseURL: `${llm.url.replace(/\/+$/, '')}/v1`,
      fetch: async (url, init) => {
        sentBodies.push(JSON.parse(init!.body as string));
        return fetch(url, init);
      },
    })(SCENARIO_MODEL_ID);
    const makeTool = (id: string, marked: boolean) =>
      createTool({
        id,
        description: `Tool ${id}`,
        inputSchema: z.object({ key: z.string() }),
        ...(marked ? { providerOptions: { anthropic: { cacheControl: { type: 'ephemeral', ttl: '1h' } } } } : {}),
        execute: async () => ({ value: 42 }),
      });

    const { output } = await runLoopScenario({
      engine,
      llm,
      model,
      prompt: 'Hello',
      instructions: ['AGENT_RULE: you are a helpful assistant.'],
      inputProcessors: [new AnthropicCacheProcessor()],
      tools: {
        marked1: makeTool('marked1', true),
        marked2: makeTool('marked2', true),
        marked3: makeTool('marked3', true),
        marked4: makeTool('marked4', true),
        plain: makeTool('plain', false),
      },
      activeTools: ['plain'],
      fixtures: llm => {
        llm.on({ endpoint: 'chat' }, { content: 'Hi there.' });
      },
    });

    expect(await output.text).toContain('Hi there.');
    const [body] = sentBodies;
    expect(body!.tools?.map(tool => tool.name)).toEqual(['plain']);
    // The inactive tools' marks never reach Anthropic, so they must not use up the four slots.
    const mark = { type: 'ephemeral', ttl: '1h' };
    expect(body!.system?.at(-1)?.cache_control).toEqual(mark);
    const latest = body!.messages.at(-1)!.content as WireBlock[];
    expect(latest.at(-1)!.cache_control).toEqual(mark);
    expect(countMarks(body!)).toBe(2);
  });

  it('leaves the last block to automatic caching that prepareStep turns on', async () => {
    const llm = getMock();
    const sentBodies: Array<WireBody & { cache_control?: unknown }> = [];
    const model = createAnthropicV7({
      apiKey: 'test',
      baseURL: `${llm.url.replace(/\/+$/, '')}/v1`,
      fetch: async (url, init) => {
        sentBodies.push(JSON.parse(init!.body as string));
        return fetch(url, init);
      },
    })(SCENARIO_MODEL_ID);

    const { output } = await runLoopScenario({
      engine,
      llm,
      model,
      prompt: 'Hello',
      instructions: ['AGENT_RULE: you are a helpful assistant.'],
      inputProcessors: [new AnthropicCacheProcessor()],
      // prepareStep runs after the input processors, so only the request the step sends shows this.
      prepareStep: () => ({ providerOptions: { anthropic: { cacheControl: { type: 'ephemeral' } } } }),
      fixtures: llm => {
        llm.on({ endpoint: 'chat' }, { content: 'Hi there.' });
      },
    });

    expect(await output.text).toContain('Hi there.');
    const [body] = sentBodies;
    expect(body!.cache_control).toEqual({ type: 'ephemeral' });
    const latest = body!.messages.at(-1)!.content as WireBlock[];
    expect(latest.at(-1)!.cache_control).toBeUndefined();
    expect(body!.system?.at(-1)?.cache_control).toEqual({ type: 'ephemeral', ttl: '1h' });
    expect(countMarks(body!)).toBe(2);
  });

  it('still marks the prompt when prepareStep leaves four marked tools out of the step', async () => {
    const llm = getMock();
    const sentBodies: WireBody[] = [];
    const model = createAnthropicV7({
      apiKey: 'test',
      baseURL: `${llm.url.replace(/\/+$/, '')}/v1`,
      fetch: async (url, init) => {
        sentBodies.push(JSON.parse(init!.body as string));
        return fetch(url, init);
      },
    })(SCENARIO_MODEL_ID);
    const makeTool = (id: string, marked: boolean) =>
      createTool({
        id,
        description: `Tool ${id}`,
        inputSchema: z.object({ key: z.string() }),
        ...(marked ? { providerOptions: { anthropic: { cacheControl: { type: 'ephemeral', ttl: '1h' } } } } : {}),
        execute: async () => ({ value: 42 }),
      });

    const { output } = await runLoopScenario({
      engine,
      llm,
      model,
      prompt: 'Hello',
      instructions: ['AGENT_RULE: you are a helpful assistant.'],
      inputProcessors: [new AnthropicCacheProcessor()],
      tools: {
        marked1: makeTool('marked1', true),
        marked2: makeTool('marked2', true),
        marked3: makeTool('marked3', true),
        marked4: makeTool('marked4', true),
        plain: makeTool('plain', false),
      },
      prepareStep: () => ({ activeTools: ['plain'] }),
      fixtures: llm => {
        llm.on({ endpoint: 'chat' }, { content: 'Hi there.' });
      },
    });

    expect(await output.text).toContain('Hi there.');
    const [body] = sentBodies;
    expect(body!.tools?.map(tool => tool.name)).toEqual(['plain']);
    const mark = { type: 'ephemeral', ttl: '1h' };
    expect(body!.system?.at(-1)?.cache_control).toEqual(mark);
    const latest = body!.messages.at(-1)!.content as WireBlock[];
    expect(latest.at(-1)!.cache_control).toEqual(mark);
    expect(countMarks(body!)).toBe(2);
  });

  it.each([
    { how: 'the call', options: { toolChoice: 'none' as const } },
    { how: 'prepareStep', options: { prepareStep: () => ({ toolChoice: 'none' as const }) } },
  ])(
    'still marks the prompt when $how turns tools off and native structured output drops them',
    async ({ options }) => {
      const llm = getMock();
      const sentBodies: WireBody[] = [];
      const model = createAnthropicV7({
        apiKey: 'test',
        baseURL: `${llm.url.replace(/\/+$/, '')}/v1`,
        fetch: async (url, init) => {
          sentBodies.push(JSON.parse(init!.body as string));
          return fetch(url, init);
        },
      })(SCENARIO_MODEL_ID);
      const makeTool = (id: string) =>
        createTool({
          id,
          description: `Tool ${id}`,
          inputSchema: z.object({ key: z.string() }),
          providerOptions: { anthropic: { cacheControl: { type: 'ephemeral', ttl: '1h' } } },
          execute: async () => ({ value: 42 }),
        });

      await runLoopScenario({
        engine,
        llm,
        model,
        prompt: 'Return a summary.',
        instructions: ['AGENT_RULE: be brief.'],
        inputProcessors: [new AnthropicCacheProcessor()],
        tools: {
          marked1: makeTool('marked1'),
          marked2: makeTool('marked2'),
          marked3: makeTool('marked3'),
          marked4: makeTool('marked4'),
        },
        structuredOutput: { schema: z.object({ summary: z.string() }) },
        ...options,
        fixtures: llm => {
          llm.on({ endpoint: 'chat' }, { content: '{"summary":"Done."}' });
        },
      });

      const [body] = sentBodies;
      // The request sends none of the marked tools, so their marks take no slot.
      expect(body!.tools?.map(tool => tool.name) ?? []).not.toEqual(expect.arrayContaining(['marked1']));
      const mark = { type: 'ephemeral', ttl: '1h' };
      expect(body!.system?.at(-1)?.cache_control).toEqual(mark);
      const latest = body!.messages.at(-1)!.content as WireBlock[];
      expect(latest.at(-1)!.cache_control).toEqual(mark);
      expect(countMarks(body!)).toBe(2);
    },
  );
});
