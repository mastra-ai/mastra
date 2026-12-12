import { describe, expect, it } from 'vitest';

import {
  PROCESSOR_MESSAGE_PREVIEW_MAX_LENGTH,
  summarizeActiveToolsForSpan,
  summarizeProcessorMessagesForSpan,
  summarizeProcessorModelForSpan,
  summarizeProcessorResultForSpan,
  summarizeProcessorToolsForSpan,
  summarizeToolChoiceForSpan,
  snapshotProcessorSystemMessages,
} from './span-payload';

describe('processor span summaries', () => {
  it('summarizes models to the standard safe shape', () => {
    expect(
      summarizeProcessorModelForSpan({
        modelId: 'gpt-test',
        provider: 'openai',
        specificationVersion: 'v2',
        apiKey: 'secret',
      }),
    ).toEqual({
      modelId: 'gpt-test',
      provider: 'openai',
      specificationVersion: 'v2',
    });

    expect(
      summarizeProcessorModelForSpan({
        id: 'legacy-model',
        provider: 'anthropic',
        specificationVersion: 'v1',
      }),
    ).toEqual({
      modelId: 'legacy-model',
      provider: 'anthropic',
      specificationVersion: 'v1',
    });
  });

  it('summarizes tools and active tools with ids and names', () => {
    const tools = {
      weather: {
        id: 'weather-tool',
        name: 'Weather Tool',
        description: 'Checks the weather',
        client: { token: 'secret' },
      },
      search: {
        description: 'Searches the web',
      },
    };

    expect(summarizeProcessorToolsForSpan(tools)).toEqual([
      {
        id: 'weather-tool',
        name: 'Weather Tool',
        description: 'Checks the weather',
      },
      {
        id: 'search',
        name: 'search',
        description: 'Searches the web',
      },
    ]);

    expect(summarizeActiveToolsForSpan(['weather-tool', 'search'], tools)).toEqual([
      {
        id: 'weather-tool',
        name: 'Weather Tool',
      },
      {
        id: 'search',
        name: 'search',
      },
    ]);

    expect(summarizeActiveToolsForSpan(['weather', 'search'], tools)).toEqual([
      {
        id: 'weather-tool',
        name: 'Weather Tool',
      },
      {
        id: 'search',
        name: 'search',
      },
    ]);

    expect(summarizeProcessorToolsForSpan({})).toEqual([]);
    expect(summarizeActiveToolsForSpan([], tools)).toEqual([]);
  });

  it('normalizes toolChoice to a stable object shape', () => {
    const tools = {
      weather: {
        id: 'weather-tool',
        name: 'Weather Tool',
      },
    };

    expect(summarizeToolChoiceForSpan('auto', tools)).toEqual({ type: 'auto' });
    expect(summarizeToolChoiceForSpan({ type: 'tool', toolName: 'weather-tool' }, tools)).toEqual({
      type: 'tool',
      tool: {
        id: 'weather-tool',
        name: 'Weather Tool',
      },
    });
    expect(summarizeToolChoiceForSpan({ type: 'tool', toolName: 'weather' }, tools)).toEqual({
      type: 'tool',
      tool: {
        id: 'weather-tool',
        name: 'Weather Tool',
      },
    });
  });

  it('summarizes output results without carrying raw step arrays', () => {
    expect(
      summarizeProcessorResultForSpan({
        text: 'done',
        finishReason: 'stop',
        toolCalls: [{ toolName: 'weather' }],
        steps: [{ text: 'step 1' }, { text: 'step 2' }],
        providerOptions: { headers: { Authorization: 'Bearer secret' } },
      }),
    ).toEqual({
      text: 'done',
      finishReason: 'stop',
      toolCalls: [{ toolName: 'weather' }],
      stepCount: 2,
    });
  });
});

describe('summarizeProcessorMessagesForSpan', () => {
  const dbMessage = (id: string, role: string, text: string) => ({
    id,
    role,
    createdAt: new Date(0),
    content: { format: 2, parts: [{ type: 'text', text }] },
  });

  it('returns undefined when no list was recorded', () => {
    expect(summarizeProcessorMessagesForSpan(undefined)).toBeUndefined();
    expect(summarizeProcessorMessagesForSpan('hello')).toBeUndefined();
  });

  it('summarizes an empty list as a zero count', () => {
    expect(summarizeProcessorMessagesForSpan([])).toEqual({ count: 0, roles: [] });
    expect(summarizeProcessorMessagesForSpan([], [])).toEqual({ count: 0, roles: [], systemCount: 0 });
  });

  it('reads DB messages, string content and provider-format content arrays', () => {
    expect(
      summarizeProcessorMessagesForSpan([dbMessage('m1', 'user', 'hi'), dbMessage('m2', 'assistant', 'hello there')]),
    ).toEqual({ count: 2, roles: ['user', 'assistant'], latest: 'hello there' });

    expect(summarizeProcessorMessagesForSpan([{ role: 'user', content: 'plain string' }])).toEqual({
      count: 1,
      roles: ['user'],
      latest: 'plain string',
    });

    expect(
      summarizeProcessorMessagesForSpan([
        { role: 'system', content: 'be terse' },
        {
          role: 'user',
          content: [
            { type: 'text', text: 'look' },
            { type: 'image', image: 'data' },
          ],
        },
      ]),
    ).toEqual({ count: 2, roles: ['system', 'user'], latest: 'look [image]' });
  });

  it('names tool parts without their arguments or results', () => {
    const summary = summarizeProcessorMessagesForSpan([
      {
        role: 'assistant',
        content: [
          { type: 'tool-call', toolName: 'weather', input: { city: 'x'.repeat(10_000) } },
          { type: 'tool-result', toolName: 'weather', output: 'y'.repeat(10_000) },
        ],
      },
    ]);
    expect(summary?.latest).toBe('[tool-call: weather] [tool-result: weather]');
  });

  it('names a stored tool invocation by what its state says happened', () => {
    const invocation = (state: string) => ({
      role: 'assistant',
      content: {
        format: 2,
        parts: [{ type: 'tool-invocation', toolInvocation: { state, toolName: 'weather', args: {}, result: 'sunny' } }],
      },
    });
    expect(summarizeProcessorMessagesForSpan([invocation('call')])?.latest).toBe('[tool-call: weather]');
    expect(summarizeProcessorMessagesForSpan([invocation('result')])?.latest).toBe('[tool-result: weather]');
    expect(summarizeProcessorMessagesForSpan([invocation('output-error')])?.latest).toBe('[tool-error: weather]');
  });

  it('skips system and developer messages for the latest preview and summarizes the system side', () => {
    expect(
      summarizeProcessorMessagesForSpan(
        [dbMessage('m1', 'user', 'question'), { role: 'system', content: 'late system' }],
        [{ role: 'system', content: 'instructions' }],
      ),
    ).toEqual({
      count: 2,
      roles: ['user', 'system'],
      latest: 'question',
      systemCount: 1,
      latestSystem: 'instructions',
    });
  });

  it('stays bounded for a large conversation', () => {
    const big = 'z'.repeat(20_000);
    const messages = Array.from({ length: 50 }, (_, index) =>
      dbMessage(`m${index}`, index % 2 ? 'assistant' : 'user', big),
    );
    expect(JSON.stringify(messages).length).toBeGreaterThan(1_000_000);

    const summary = summarizeProcessorMessagesForSpan(messages, [{ role: 'system', content: big }]);
    expect(summary?.count).toBe(50);
    expect(summary?.latest?.length).toBe(PROCESSOR_MESSAGE_PREVIEW_MAX_LENGTH + 1);
    expect(JSON.stringify(summary).length).toBeLessThan(1024);
  });

  it('caps the role list', () => {
    const messages = Array.from({ length: 20 }, (_, index) => ({ role: `role-${index}`, content: 'x' }));
    expect(summarizeProcessorMessagesForSpan(messages)?.roles).toHaveLength(8);
  });
});

describe('snapshotProcessorSystemMessages', () => {
  it('keeps the recorded list unchanged when a message or its parts are edited in place', () => {
    const live: any[] = [
      { role: 'system', content: 'Original instructions' },
      { role: 'system', content: [{ type: 'text', text: 'Original part' }] },
    ];
    const snapshot = snapshotProcessorSystemMessages(live);

    live[0].content = 'Changed instructions';
    live[1].content[0].text = 'Changed part';
    live.push({ role: 'system', content: 'Appended' });

    expect(snapshot).toEqual([
      { role: 'system', content: 'Original instructions' },
      { role: 'system', content: [{ type: 'text', text: 'Original part' }] },
    ]);
  });
});
