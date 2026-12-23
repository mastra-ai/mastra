import { describe, expect, it } from 'vitest';

import { buildMessagesFromChunks } from '../../../loop/workflows/agentic-execution/build-messages-from-chunks';
import { toolCallSchemaKeyOrder } from '../../../processors/provider-history-compat';
import { convertFullStreamChunkToMastra } from '../../../stream/aisdk/v5/transform';
import { MessageList } from '../message-list';
import { withStreamedToolArgsOrder } from '../utils/tool-args-order';

const RAW = '{"zip":"75001","options":{"units":"c","days":[{"to":2,"from":1}]},"city":"Paris"}';
const SORTED = '{"city":"Paris","options":{"days":[{"from":1,"to":2}],"units":"c"},"zip":"75001"}';
const FINISH = { type: 'finish', payload: { finishReason: 'tool-calls', usage: {} } };

// Mimics Postgres jsonb, which reorders object keys (shorter first, then bytewise).
const jsonb = (value: any): any => {
  if (Array.isArray(value)) return value.map(jsonb);
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(
    Object.keys(value)
      .sort((a, b) => a.length - b.length || (a < b ? -1 : 1))
      .map(key => [key, jsonb(value[key])]),
  );
};

function responseMessages(options: { args?: any; call?: any; metadata?: any; result?: any } = {}) {
  return buildMessagesFromChunks({
    chunks: [
      {
        type: 'tool-call',
        payload: { toolCallId: 'call-1', toolName: 'weather', args: options.args ?? JSON.parse(RAW), ...options.call },
        ...(options.metadata ? { metadata: options.metadata } : {}),
      },
      ...(options.result
        ? [{ type: 'tool-result', payload: { toolCallId: 'call-1', toolName: 'weather', ...options.result } }]
        : []),
      FINISH,
    ],
    messageId: 'response-1',
  } as any);
}

function listOf(messages: any[]) {
  const list = new MessageList({ threadId: 'thread-1' });
  list.add({ role: 'user', content: 'Weather?' }, 'input');
  for (const message of messages) list.add(message, 'response');
  return list;
}

function reload(list: MessageList) {
  return new MessageList({ threadId: 'thread-1' }).deserialize(jsonb(JSON.parse(JSON.stringify(list.serialize()))));
}

const inputs = (prompt: any[]) =>
  prompt
    .flatMap(m => (Array.isArray(m.content) ? m.content : []))
    .filter(p => p.type === 'tool-call')
    .map(p => JSON.stringify(p.input));

const result = { result: { sky: 'clear' } };

const withResult = (part: Record<string, unknown> = {}, args: any = {}) => ({
  id: 'response-1',
  role: 'assistant',
  createdAt: new Date(),
  content: {
    format: 2,
    parts: [
      {
        type: 'tool-invocation',
        toolInvocation: { state: 'result', toolCallId: 'call-1', toolName: 'weather', args, result: { sky: 'clear' } },
        ...part,
      },
    ],
  },
});

describe('tool argument key order', () => {
  it.each(['aiV5', 'aiV6', 'aiV7'] as const)('keeps the order the model wrote in %s prompts after jsonb', async sdk => {
    const list = listOf(responseMessages({ result }));

    expect(inputs((await list.get.all[sdk].llmPrompt()) as any[])).toEqual([RAW]);
    expect(inputs((await reload(list).get.all[sdk].llmPrompt()) as any[])).toEqual([RAW]);
  });

  it('keeps the order of a provider-executed call whose result replaces the call metadata', async () => {
    const messages = responseMessages({
      call: { providerExecuted: true, providerMetadata: { openai: { itemId: 'call-item' } } },
      result: { ...result, providerExecuted: true, providerMetadata: { mastra: { modelOutput: 'x' } } },
    });

    expect(inputs((await reload(listOf(messages)).get.all.aiV5.llmPrompt()) as any[])).toEqual([RAW]);
  });

  it('keeps the order and both Gemini thought signatures of a server tool call', async () => {
    const google = (thoughtSignature: string) => ({ google: { serverToolCallId: 'call-1', thoughtSignature } });
    const built = responseMessages({
      call: { providerExecuted: true, providerMetadata: google('call-signature') },
      result: { ...result, providerMetadata: google('result-signature') },
    });
    const v6App = new MessageList({ threadId: 'thread-1' });
    v6App.add(jsonb(JSON.parse(JSON.stringify((listOf(built).get.all as any).aiV6.ui()))), 'input');

    for (const list of [listOf(built), reload(listOf(built)), v6App]) {
      const prompt = (await list.get.all.aiV5.llmPrompt()) as any[];
      const parts = prompt.flatMap(m => (Array.isArray(m.content) ? m.content : []));
      const signature = (type: string) => parts.find(p => p.type === type)?.providerOptions.google.thoughtSignature;

      expect(inputs(prompt)).toEqual([RAW]);
      expect(signature('tool-call')).toBe('call-signature');
      expect(signature('tool-result')).toBe('result-signature');
    }
  });

  it.each([
    { provider: 'google', call: { serverToolCallId: 'call-1' }, result: { serverToolCallId: 'call-1' } },
    { provider: 'openai', call: { itemId: 'tsc_1' }, result: { itemId: 'tso_1' } },
  ])('keeps a hosted $provider tool_search call and its order', async ({ provider, call, result: resultItem }) => {
    const args = { queries: ['cache'], filter: { tag: 'a', group: 'b' }, call_id: null };
    const built = responseMessages({
      args,
      call: { toolName: 'tool_search', providerExecuted: true, providerMetadata: { [provider]: call } },
      result: { ...result, toolName: 'tool_search', providerMetadata: { [provider]: resultItem } },
    });

    for (const list of [listOf(built), reload(listOf(built))]) {
      expect(inputs((await list.get.all.aiV5.llmPrompt()) as any[])).toEqual([JSON.stringify(args)]);
    }
  });

  it.each([
    { name: 'no order for arguments that cannot be parsed', input: RAW.slice(0, -10), sent: '{}', saved: false },
    { name: 'the written order of repaired arguments', input: RAW.replace('"zip"', 'zip'), sent: RAW, saved: true },
  ])('saves $name', async ({ input, sent, saved }) => {
    const chunk = withStreamedToolArgsOrder(
      convertFullStreamChunkToMastra(
        { type: 'tool-call', toolCallId: 'call-1', toolName: 'weather', input },
        {
          runId: 'run-1',
        },
      ) as any,
    ) as any;
    const built = responseMessages({ call: chunk.payload, result });

    expect(Boolean(chunk.payload.argsParseError)).toBe(!saved);
    expect(JSON.stringify([chunk, built]).includes('toolArgsOrder')).toBe(saved);
    for (const list of [listOf(built), reload(listOf(built))]) {
      expect(inputs((await list.get.all.aiV5.llmPrompt()) as any[])).toEqual([sent]);
    }
  });

  it('keeps the order when a later result message brings its own Mastra metadata', async () => {
    const list = listOf([
      ...responseMessages(),
      withResult({ providerMetadata: { mastra: { modelOutput: { type: 'text', value: 'clear' } } } }),
    ]);

    expect(inputs((await reload(list).get.all.aiV5.llmPrompt()) as any[])).toEqual([RAW]);
  });

  it('sends edited values in the saved order while every key is unchanged', async () => {
    const messages = responseMessages({ result });
    (messages[0]!.content.parts[0] as any).toolInvocation.args.city = 'Lyon';

    expect(inputs((await reload(listOf(messages)).get.all.aiV5.llmPrompt()) as any[])).toEqual([
      RAW.replace('Paris', 'Lyon'),
    ]);
  });

  it.each([
    ['added', (args: any) => (args.extra = true)],
    ['removed', (args: any) => delete args.options.units],
    ['renamed', (args: any) => ((args.town = args.city), delete args.city)],
    ['removed from an array', (args: any) => args.options.days.pop()],
  ])('uses the fixed order when a key was %s', async (_name, edit) => {
    const messages = responseMessages({ result });
    const { args } = (messages[0]!.content.parts[0] as any).toolInvocation;
    edit(args);

    const [input] = inputs((await listOf(messages).get.all.aiV5.llmPrompt()) as any[]);
    expect(JSON.parse(input!)).toEqual(args);
    expect(Object.keys(JSON.parse(input!))).toEqual(Object.keys(args).sort());
  });

  it('keeps the fixed order for messages saved without an order', async () => {
    const list = listOf([withResult({}, JSON.parse(RAW))]);

    expect(inputs((await list.get.all.aiV5.llmPrompt()) as any[])).toEqual([SORTED]);
    expect(inputs((await reload(list).get.all.aiV5.llmPrompt()) as any[])).toEqual([SORTED]);
  });

  it('recovers the order with the arguments when a tool result arrives on its own', async () => {
    const list = listOf(responseMessages());
    const stored = list.get.all.db();
    const resumed = new MessageList({ threadId: 'thread-1' });
    resumed.add(stored, 'memory');
    resumed.add({ role: 'user', content: 'Next' }, 'input');
    resumed.add(
      {
        role: 'tool',
        content: [
          {
            type: 'tool-result',
            toolCallId: 'call-1',
            toolName: 'weather',
            output: { type: 'json', value: { sky: 'clear' } },
          },
        ],
      },
      'input',
    );
    const recovered = resumed.get.input.db().flatMap(m => m.content.parts.filter(p => p.type === 'tool-invocation'));

    expect(recovered).toHaveLength(1);
    const alone = new MessageList({ threadId: 'thread-1' });
    alone.add({ ...stored.at(-1)!, id: 'recovered', content: { format: 2, parts: jsonb(recovered) } } as any, 'memory');
    expect(inputs((await alone.get.all.aiV5.llmPrompt()) as any[])).toEqual([RAW]);
  });

  it.each(['aiV5', 'aiV6'] as const)('keeps the order when the app sends back its %s UI messages', async sdk => {
    const ui = (listOf(responseMessages({ result })).get.all as any)[sdk].ui();
    const fromApp = new MessageList({ threadId: 'thread-1' });
    fromApp.add(jsonb(JSON.parse(JSON.stringify(ui))), 'input');

    expect(inputs((await fromApp.get.all.aiV5.llmPrompt()) as any[])).toEqual([RAW]);
  });

  it('keeps the order when AI SDK v6 result metadata joins the call metadata', async () => {
    const ui = (listOf(responseMessages({ result })).get.all as any).aiV6.ui();
    const part = ui.flatMap((m: any) => m.parts).find((p: any) => p.type === 'tool-weather');
    part.resultProviderMetadata = { mastra: { modelOutput: { type: 'text', value: 'clear' } } };
    const fromApp = new MessageList({ threadId: 'thread-1' });
    fromApp.add(jsonb(JSON.parse(JSON.stringify(ui))), 'input');

    expect(inputs((await fromApp.get.all.aiV5.llmPrompt()) as any[])).toEqual([RAW]);
  });

  it('sends the same bytes before and after a save when arguments hold values JSON changes', async () => {
    class Unit {
      name = 'c';
      base = 10;
    }
    const args = { zip: 1, skipped: undefined, when: new Date(0), unit: new Unit(), city: 'Paris' };
    const list = listOf(responseMessages({ args, result }));
    const expected = JSON.stringify(args);

    expect(inputs((await list.get.all.aiV5.llmPrompt()) as any[])).toEqual([expected]);
    expect(inputs((await reload(list).get.all.aiV5.llmPrompt()) as any[])).toEqual([expected]);
  });

  it.each([
    ['too few positions', (order: string) => order.replace(/[^;]*$/, '0')],
    ['a repeated position', (order: string) => order.replace(/:[^;]*/, ':0,0,0')],
    ['a position out of range', (order: string) => order.replace(/:[^;]*/, ':0,1,9')],
    ['text for a position', (order: string) => order.replace(/:[^;]*/, ':0,1,?')],
    ['an extra object', (order: string) => `${order};1,0`],
    ['no positions', (order: string) => order.slice(0, order.indexOf(':'))],
    ['another fingerprint', (order: string) => `x${order}`],
  ])('sends every key and value in the fixed order when the saved order has %s', async (_name, corrupt) => {
    const messages = responseMessages({ result });
    const { mastra } = (messages[0]!.content.parts[0] as any).providerMetadata;
    mastra.toolArgsOrder = corrupt(mastra.toolArgsOrder);

    expect(inputs((await listOf(messages).get.all.aiV5.llmPrompt()) as any[])).toEqual([SORTED]);
  });

  it('does not reorder a call with a saved order to match the tool schema', async () => {
    const tools = { weather: { parameters: { properties: { city: {}, options: {}, zip: {} } } } } as any;
    const prompt = (await listOf(responseMessages({ result })).get.all.aiV5.llmPrompt()) as any;
    const ordered = toolCallSchemaKeyOrder.applyToPrompt!({ prompt, tools } as any) ?? prompt;

    expect(inputs(ordered)).toEqual([RAW]);
  });

  it('saves the order without argument names or values, and only when it matters', () => {
    const saved = (args: any) => (responseMessages({ args })[0]!.content.parts[0] as any).providerMetadata?.mastra;

    expect(JSON.stringify(saved(JSON.parse(RAW)))).not.toMatch(/zip|options|units|days|city|75001|Paris/);
    expect(saved({ city: 'Paris' })).toBeUndefined();
    expect(saved({})).toBeUndefined();
  });

  it('drops the order from transcripts and UI messages that show other argument keys', () => {
    const transformed = { hidden: true };
    const list = listOf(
      responseMessages({
        result,
        metadata: {
          mastra: {
            toolPayloadTransform: {
              transcript: { 'input-available': { transformed } },
              display: { 'input-available': { transformed } },
            },
          },
        },
      }),
    );
    const metadataOf = (part: any) => part.providerMetadata ?? part.callProviderMetadata;
    const find = (messages: any[], type: string) =>
      messages.flatMap(m => m.content?.parts ?? m.parts).find((p: any) => p.type === type);

    expect(find((list.get.all as any).aiV5.ui(), 'tool-weather').input).toEqual(transformed);
    expect(metadataOf(find((list.get.all as any).aiV5.ui(), 'tool-weather')).mastra).not.toHaveProperty(
      'toolArgsOrder',
    );
    expect(metadataOf(find((list.get.all as any).aiV6.ui(), 'tool-weather')).mastra).not.toHaveProperty(
      'toolArgsOrder',
    );
    const saved = find(list.drainUnsavedMessages(), 'tool-invocation');
    expect(saved.toolInvocation.args).toEqual(transformed);
    expect(saved.providerMetadata.mastra).not.toHaveProperty('toolArgsOrder');
  });

  it('drops an order that no longer fits when the message is saved', () => {
    const messages = responseMessages({ result });
    (messages[0]!.content.parts[0] as any).toolInvocation.args = { other: 1, keys: 2 };
    const saved = listOf(messages)
      .drainUnsavedMessages()
      .flatMap(m => m.content.parts)
      .find(p => p.type === 'tool-invocation') as any;

    expect(saved.providerMetadata?.mastra ?? {}).not.toHaveProperty('toolArgsOrder');
  });

  it('keeps an own __proto__ key as data', async () => {
    const raw = '{"b":1,"__proto__":{"y":1,"x":2},"a":2}';
    const list = listOf(responseMessages({ args: JSON.parse(raw), result }));

    expect(inputs((await list.get.all.aiV5.llmPrompt()) as any[])).toEqual([raw]);
  });
});
