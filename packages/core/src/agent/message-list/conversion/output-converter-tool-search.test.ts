import { describe, expect, it } from 'vitest';
import { AIV5Adapter } from '../adapters';
import { MessageList } from '../index';
import type { MastraDBMessage } from '../index';
import type { AIV5Type } from '../types';
import { aiV5UIMessagesToAIV5ModelMessages } from './output-converter';

/**
 * Tests for OpenAI hosted `tool_search` (Responses API) replay handling.
 *
 * The provider assigns the call and result of a hosted tool_search DIFFERENT
 * item ids (`tsc_…` for the call, `tso_…` for the output). Stored history
 * keeps both on the merged tool part (`itemId` + `resultItemId`); when the
 * part is converted back to model messages, each side must carry its own id
 * so the provider emits two distinct `item_reference`s instead of the same
 * one twice ("Duplicate item found with id tso_…").
 *
 * A hosted tool_search part whose provider item ids were lost (e.g. a UI
 * round-trip that strips providerMetadata) cannot be replayed at all: the
 * provider rebuilds a `tool_search_call` without `arguments` and leaves an
 * orphan `function_call_output`, both 400s. Such parts are dropped from
 * prompts.
 */

type ToolUIPartLike = AIV5Type.UIMessage['parts'][number];

const makeMessage = (parts: AIV5Type.UIMessage['parts'], id = 'msg-1'): AIV5Type.UIMessage => ({
  id,
  role: 'assistant',
  parts,
});

const collectOpenAIItemMetadata = (messages: AIV5Type.ModelMessage[]) => {
  const entries: Array<{ partType: string; openai: Record<string, unknown> }> = [];
  for (const msg of messages) {
    if (typeof msg.content === 'string') continue;
    for (const part of msg.content) {
      const providerOptions = (part as { providerOptions?: Record<string, Record<string, unknown>> }).providerOptions;
      if (providerOptions?.openai) {
        entries.push({ partType: part.type, openai: providerOptions.openai });
      }
    }
  }
  return entries;
};

describe('aiV5UIMessagesToAIV5ModelMessages — hosted tool_search replay', () => {
  it('should give the tool-call and tool-result parts their own item ids (no duplicate references)', () => {
    const msg = makeMessage([
      {
        type: 'tool-tool_search',
        toolCallId: 'tsc_1',
        state: 'output-available',
        input: { queries: ['cache'], call_id: null },
        output: { tools: ['get_block'] },
        providerExecuted: true,
        callProviderMetadata: { openai: { itemId: 'tsc_1', resultItemId: 'tso_1' } },
      } as ToolUIPartLike,
    ]);

    const result = aiV5UIMessagesToAIV5ModelMessages([msg], [], 'prompt');

    const entries = collectOpenAIItemMetadata(result);
    const callEntry = entries.find(e => e.partType === 'tool-call');
    const resultEntry = entries.find(e => e.partType === 'tool-result');

    expect(callEntry?.openai).toEqual({ itemId: 'tsc_1' });
    expect(resultEntry?.openai).toEqual({ itemId: 'tso_1' });

    const itemIds = entries.map(e => e.openai.itemId);
    expect(new Set(itemIds).size).toBe(itemIds.length);
    expect(entries.every(e => !('resultItemId' in e.openai))).toBe(true);
  });

  it('should split azure-namespace item ids the same way', () => {
    // RESPONSE_ITEM_ID_PROVIDERS covers azure too; the split must not be openai-only.
    const msg = makeMessage([
      {
        type: 'tool-tool_search',
        toolCallId: 'tsc_az',
        state: 'output-available',
        input: { queries: ['cache'], call_id: null },
        output: { tools: ['get_block'] },
        providerExecuted: true,
        callProviderMetadata: { azure: { itemId: 'tsc_az', resultItemId: 'tso_az' } },
      } as ToolUIPartLike,
    ]);

    const result = aiV5UIMessagesToAIV5ModelMessages([msg], [], 'prompt');

    const entries: Array<{ partType: string; azure: Record<string, unknown> }> = [];
    for (const m of result) {
      if (typeof m.content === 'string') continue;
      for (const part of m.content) {
        const azure = (part as { providerOptions?: Record<string, Record<string, unknown>> }).providerOptions?.azure;
        if (azure) entries.push({ partType: part.type, azure });
      }
    }

    expect(entries.find(e => e.partType === 'tool-call')?.azure).toEqual({ itemId: 'tsc_az' });
    expect(entries.find(e => e.partType === 'tool-result')?.azure).toEqual({ itemId: 'tso_az' });
    expect(entries.every(e => !('resultItemId' in e.azure))).toBe(true);
  });

  it('should drop a hosted tool_search part whose provider item ids were lost (unreplayable)', () => {
    const messages: AIV5Type.UIMessage[] = [
      makeMessage(
        [
          {
            type: 'tool-tool_search',
            toolCallId: 'tsc_1',
            state: 'output-available',
            input: { queries: ['cache'], call_id: null },
            output: { tools: ['get_block'] },
            providerExecuted: true,
          } as ToolUIPartLike,
          { type: 'text', text: 'Found the tool.' },
        ],
        'msg-1',
      ),
      { id: 'msg-2', role: 'user', parts: [{ type: 'text', text: 'next question' }] },
    ];

    const result = aiV5UIMessagesToAIV5ModelMessages(messages, [], 'prompt');

    const allParts = result.flatMap(m => (typeof m.content === 'string' ? [] : m.content));
    const toolParts = allParts.filter(p => p.type === 'tool-call' || p.type === 'tool-result');
    expect(toolParts).toHaveLength(0);
    expect(result.some(m => m.role === 'tool')).toBe(false);
    // The rest of the assistant turn survives.
    expect(allParts.some(p => p.type === 'text' && p.text === 'Found the tool.')).toBe(true);
  });

  it.each([
    ['output-available', { output: { tools: ['get_block'] } }],
    ['output-error', { errorText: 'search failed' }],
  ])('should keep a hosted tool_search from another provider (%s)', (state, outcome) => {
    const google = { signature: 'SIG' };
    const msg = makeMessage([
      {
        type: 'tool-tool_search',
        toolCallId: 'search_1',
        state,
        input: { queries: ['cache'] },
        ...outcome,
        providerExecuted: true,
        callProviderMetadata: { google },
      } as ToolUIPartLike,
    ]);

    const result = aiV5UIMessagesToAIV5ModelMessages([msg], [], 'prompt');

    const parts = result.flatMap(m => (typeof m.content === 'string' ? [] : m.content));
    expect(parts.map(p => p.type)).toEqual(['tool-call', 'tool-result']);
    expect(parts[0]).toMatchObject({ toolCallId: 'search_1', providerOptions: { google } });
  });

  it.each([
    ['only Mastra metadata', { mastra: { modelOutput: { type: 'text', value: 'x' } } }],
    ['OpenAI metadata without an item id', { openai: {}, google: { signature: 'SIG' } }],
  ])('should still drop a hosted tool_search with %s', (_name, callProviderMetadata) => {
    const msg = makeMessage([
      {
        type: 'tool-tool_search',
        toolCallId: 'search_1',
        state: 'output-available',
        input: { queries: ['cache'], call_id: null },
        output: { tools: ['get_block'] },
        providerExecuted: true,
        callProviderMetadata,
      } as ToolUIPartLike,
    ]);

    const result = aiV5UIMessagesToAIV5ModelMessages([msg], [], 'prompt');

    const parts = result.flatMap(m => (typeof m.content === 'string' ? [] : m.content));
    expect(parts.filter(p => p.type === 'tool-call' || p.type === 'tool-result')).toHaveLength(0);
  });

  it('should drop an assistant message entirely when its only part is an unreplayable tool_search part', () => {
    const messages: AIV5Type.UIMessage[] = [
      makeMessage([
        {
          type: 'tool-tool_search',
          toolCallId: 'tsc_1',
          state: 'output-available',
          input: { queries: ['cache'], call_id: null },
          output: { tools: ['get_block'] },
          providerExecuted: true,
        } as ToolUIPartLike,
      ]),
      { id: 'msg-2', role: 'user', parts: [{ type: 'text', text: 'next question' }] },
    ];

    const result = aiV5UIMessagesToAIV5ModelMessages(messages, [], 'prompt');

    expect(result.some(m => m.role === 'assistant')).toBe(false);
    expect(result.some(m => m.role === 'user')).toBe(true);
  });

  it('should drop a completed hosted tool_search that carries only ONE item id (legacy stored history)', () => {
    // History persisted before call/result ids were kept apart holds a single
    // item id — whichever half wrote last, typically the result's (`tso_…`).
    // Prompt conversion copies that one id onto BOTH model parts and the split
    // is a no-op without `resultItemId`, so the request carries the same
    // `item_reference` twice ("Duplicate item found"). Unreplayable: drop it.
    const msg = makeMessage([
      {
        type: 'tool-tool_search',
        toolCallId: 'tsc_1',
        state: 'output-available',
        input: { queries: ['cache'], call_id: null },
        output: { tools: ['get_block'] },
        providerExecuted: true,
        callProviderMetadata: { openai: { itemId: 'tso_1' } },
      } as ToolUIPartLike,
    ]);

    const result = aiV5UIMessagesToAIV5ModelMessages([msg], [], 'prompt');

    const allParts = result.flatMap(m => (typeof m.content === 'string' ? [] : m.content));
    const toolParts = allParts.filter(p => p.type === 'tool-call' || p.type === 'tool-result');
    expect(toolParts).toHaveLength(0);

    const itemIds = collectOpenAIItemMetadata(result).map(e => e.openai.itemId);
    expect(new Set(itemIds).size).toBe(itemIds.length);
  });

  it('should drop a single-id completed hosted tool_search in the azure namespace too', () => {
    const msg = makeMessage([
      {
        type: 'tool-tool_search',
        toolCallId: 'tsc_az',
        state: 'output-available',
        input: { queries: ['cache'], call_id: null },
        output: { tools: ['get_block'] },
        providerExecuted: true,
        callProviderMetadata: { azure: { itemId: 'tso_az' } },
      } as ToolUIPartLike,
    ]);

    const result = aiV5UIMessagesToAIV5ModelMessages([msg], [], 'prompt');

    const allParts = result.flatMap(m => (typeof m.content === 'string' ? [] : m.content));
    expect(allParts.filter(p => p.type === 'tool-call' || p.type === 'tool-result')).toHaveLength(0);
  });

  it('should drop a completed hosted tool_search whose SELECTED namespace has only one id', () => {
    // Mixed metadata: openai carries a lone id, azure carries a full pair. The
    // guard must read both ids out of the SAME namespace it replays from —
    // otherwise azure's pair vouches for openai's lone id, the split rewrites
    // only azure, and the openai id goes out on the call AND the result
    // ("Duplicate item found").
    const msg = makeMessage([
      {
        type: 'tool-tool_search',
        toolCallId: 'tsc_mixed',
        state: 'output-available',
        input: { queries: ['cache'], call_id: null },
        output: { tools: ['get_block'] },
        providerExecuted: true,
        callProviderMetadata: {
          openai: { itemId: 'tsc_o' },
          azure: { itemId: 'tsc_a', resultItemId: 'tso_a' },
        },
      } as ToolUIPartLike,
    ]);

    const result = aiV5UIMessagesToAIV5ModelMessages([msg], [], 'prompt');

    const allParts = result.flatMap(m => (typeof m.content === 'string' ? [] : m.content));
    expect(allParts.filter(p => p.type === 'tool-call' || p.type === 'tool-result')).toHaveLength(0);
  });

  it('should not leave a duplicate reference in a namespace the split does not rewrite', () => {
    // The reverse mix: openai has the pair and replays fine, azure has a lone id
    // the split leaves alone. That leftover would otherwise be copied onto both
    // model parts and duplicate on its own.
    const msg = makeMessage([
      {
        type: 'tool-tool_search',
        toolCallId: 'tsc_mixed2',
        state: 'output-available',
        input: { queries: ['cache'], call_id: null },
        output: { tools: ['get_block'] },
        providerExecuted: true,
        callProviderMetadata: {
          openai: { itemId: 'tsc_o', resultItemId: 'tso_o' },
          azure: { itemId: 'stale_a' },
        },
      } as ToolUIPartLike,
    ]);

    const result = aiV5UIMessagesToAIV5ModelMessages([msg], [], 'prompt');

    const allParts = result.flatMap(m => (typeof m.content === 'string' ? [] : m.content));
    const toolParts = allParts.filter(p => p.type === 'tool-call' || p.type === 'tool-result');
    expect(toolParts).toHaveLength(2);

    const itemIds = toolParts.flatMap(part => {
      const providerOptions = (part as { providerOptions?: Record<string, Record<string, unknown>> }).providerOptions;
      return Object.values(providerOptions ?? {}).flatMap(namespace =>
        typeof namespace.itemId === 'string' ? [namespace.itemId] : [],
      );
    });

    expect(new Set(itemIds).size).toBe(itemIds.length);
  });

  it('should drop a single-id hosted tool_search whose one id is the CALL id', () => {
    // Which half survived depends on write order, so the drop cannot key off the
    // id looking like a result (`tso_…`) — a lone call id is equally unreplayable.
    const msg = makeMessage([
      {
        type: 'tool-tool_search',
        toolCallId: 'tsc_1',
        state: 'output-available',
        input: { queries: ['cache'], call_id: null },
        output: { tools: ['get_block'] },
        providerExecuted: true,
        callProviderMetadata: { openai: { itemId: 'tsc_1' } },
      } as ToolUIPartLike,
    ]);

    const result = aiV5UIMessagesToAIV5ModelMessages([msg], [], 'prompt');

    const allParts = result.flatMap(m => (typeof m.content === 'string' ? [] : m.content));
    expect(allParts.filter(p => p.type === 'tool-call' || p.type === 'tool-result')).toHaveLength(0);
  });

  it('should drop a single-id hosted tool_search that ended in output-error', () => {
    // A failed hosted search emits a tool-call AND a tool-result too, both stamped
    // with the part's call metadata — so a lone id duplicates exactly as it does
    // for a successful one.
    const msg = makeMessage([
      {
        type: 'tool-tool_search',
        toolCallId: 'tsc_1',
        state: 'output-error',
        input: { queries: ['cache'], call_id: null },
        errorText: 'search failed',
        providerExecuted: true,
        callProviderMetadata: { openai: { itemId: 'tso_1' } },
      } as ToolUIPartLike,
    ]);

    const result = aiV5UIMessagesToAIV5ModelMessages([msg], [], 'prompt');

    const allParts = result.flatMap(m => (typeof m.content === 'string' ? [] : m.content));
    expect(allParts.filter(p => p.type === 'tool-call' || p.type === 'tool-result')).toHaveLength(0);
  });

  it('should keep an output-error hosted tool_search that carries both ids', () => {
    const msg = makeMessage([
      {
        type: 'tool-tool_search',
        toolCallId: 'tsc_1',
        state: 'output-error',
        input: { queries: ['cache'], call_id: null },
        errorText: 'search failed',
        providerExecuted: true,
        callProviderMetadata: { openai: { itemId: 'tsc_1', resultItemId: 'tso_1' } },
      } as ToolUIPartLike,
    ]);

    const result = aiV5UIMessagesToAIV5ModelMessages([msg], [], 'prompt');

    const entries = collectOpenAIItemMetadata(result);
    expect(entries.find(e => e.partType === 'tool-call')?.openai).toEqual({ itemId: 'tsc_1' });
    expect(entries.find(e => e.partType === 'tool-result')?.openai).toEqual({ itemId: 'tso_1' });
  });

  it('should drop only the legacy single-id search when a later turn has a complete one', () => {
    const messages: AIV5Type.UIMessage[] = [
      makeMessage(
        [
          {
            type: 'tool-tool_search',
            toolCallId: 'tsc_old',
            state: 'output-available',
            input: { queries: ['cache'], call_id: null },
            output: { tools: ['get_block'] },
            providerExecuted: true,
            callProviderMetadata: { openai: { itemId: 'tso_old' } },
          } as ToolUIPartLike,
          { type: 'text', text: 'older turn' },
        ],
        'msg-1',
      ),
      { id: 'msg-2', role: 'user', parts: [{ type: 'text', text: 'and again' }] },
      makeMessage(
        [
          {
            type: 'tool-tool_search',
            toolCallId: 'tsc_new',
            state: 'output-available',
            input: { queries: ['cache'], call_id: null },
            output: { tools: ['get_block'] },
            providerExecuted: true,
            callProviderMetadata: { openai: { itemId: 'tsc_new', resultItemId: 'tso_new' } },
          } as ToolUIPartLike,
        ],
        'msg-3',
      ),
    ];

    const result = aiV5UIMessagesToAIV5ModelMessages(messages, [], 'prompt');

    const entries = collectOpenAIItemMetadata(result);
    const itemIds = entries.map(e => e.openai.itemId);
    expect(itemIds.sort()).toEqual(['tsc_new', 'tso_new']);
    expect(new Set(itemIds).size).toBe(itemIds.length);
    const allParts = result.flatMap(m => (typeof m.content === 'string' ? [] : m.content));
    // Exactly one pair survives — no metadata-less half of the dropped pair leaks through.
    expect(allParts.filter(p => p.type === 'tool-call' || p.type === 'tool-result')).toHaveLength(2);
    expect(allParts.some(p => p.type === 'text' && p.text === 'older turn')).toBe(true);
  });

  it('should keep a single-id completed hosted tool_search in response mode', () => {
    // Dropping is a prompt-building concern only. Response messages are what
    // gets persisted, so removing the part there would delete real history.
    const msg = makeMessage([
      {
        type: 'tool-tool_search',
        toolCallId: 'tsc_1',
        state: 'output-available',
        input: { queries: ['cache'], call_id: null },
        output: { tools: ['get_block'] },
        providerExecuted: true,
        callProviderMetadata: { openai: { itemId: 'tso_1' } },
      } as ToolUIPartLike,
    ]);

    const result = aiV5UIMessagesToAIV5ModelMessages([msg], [], 'response');

    const allParts = result.flatMap(m => (typeof m.content === 'string' ? [] : m.content));
    const toolCall = allParts.find(p => p.type === 'tool-call');
    const toolResult = allParts.find(p => p.type === 'tool-result');
    expect(toolCall).toMatchObject({ toolCallId: 'tsc_1', input: { queries: ['cache'] } });
    expect(toolResult).toMatchObject({ toolCallId: 'tsc_1' });
    expect(collectOpenAIItemMetadata(result).map(e => e.openai.itemId)).toContain('tso_1');
  });

  it('should keep an in-flight hosted tool_search that has only its call item id', () => {
    // A call still awaiting its provider result legitimately has one id — the
    // call's. It has no result to reference yet, so it is not unreplayable.
    const messages: AIV5Type.UIMessage[] = [
      makeMessage(
        [
          {
            type: 'tool-tool_search',
            toolCallId: 'tsc_1',
            state: 'input-available',
            input: { queries: ['cache'], call_id: null },
            providerExecuted: true,
            callProviderMetadata: { openai: { itemId: 'tsc_1' } },
          } as ToolUIPartLike,
        ],
        'msg-1',
      ),
    ];

    const result = aiV5UIMessagesToAIV5ModelMessages(messages, [], 'prompt');

    const allParts = result.flatMap(m => (typeof m.content === 'string' ? [] : m.content));
    expect(allParts.some(p => p.type === 'tool-call')).toBe(true);
  });

  it('should keep a completed client-executed tool_search that carries a single item id', () => {
    // call_id present ⇒ ordinary function call; item ids are irrelevant to it.
    const msg = makeMessage([
      {
        type: 'tool-tool_search',
        toolCallId: 'call_abc',
        state: 'output-available',
        input: { queries: ['cache'], call_id: 'call_abc' },
        output: { tools: ['get_block'] },
        callProviderMetadata: { openai: { itemId: 'msg_1' } },
      } as ToolUIPartLike,
    ]);

    const result = aiV5UIMessagesToAIV5ModelMessages([msg], [], 'prompt');

    const allParts = result.flatMap(m => (typeof m.content === 'string' ? [] : m.content));
    expect(allParts.some(p => p.type === 'tool-call')).toBe(true);
    expect(allParts.some(p => p.type === 'tool-result')).toBe(true);
  });

  it('should keep a client-executed tool_search part (non-null call_id) even without provider item ids', () => {
    const msg = makeMessage([
      {
        type: 'tool-tool_search',
        toolCallId: 'call_abc',
        state: 'output-available',
        input: { queries: ['cache'], call_id: 'call_abc' },
        output: { tools: ['get_block'] },
      } as ToolUIPartLike,
    ]);

    const result = aiV5UIMessagesToAIV5ModelMessages([msg], [], 'prompt');

    const allParts = result.flatMap(m => (typeof m.content === 'string' ? [] : m.content));
    expect(allParts.some(p => p.type === 'tool-call')).toBe(true);
    expect(allParts.some(p => p.type === 'tool-result')).toBe(true);
  });

  it('should keep a user-defined tool named tool_search that the client executes (no call_id, no item ids)', () => {
    // Only a *hosted* search replays by item reference. A plain client tool that
    // happens to share the name must not be dropped, on any provider.
    const msg = makeMessage([
      {
        type: 'tool-tool_search',
        toolCallId: 'call_user_1',
        state: 'output-available',
        input: { query: 'cache helpers' },
        output: { matches: ['get_block'] },
      } as ToolUIPartLike,
    ]);

    const result = aiV5UIMessagesToAIV5ModelMessages([msg], [], 'prompt');

    const allParts = result.flatMap(m => (typeof m.content === 'string' ? [] : m.content));
    expect(allParts.some(p => p.type === 'tool-call')).toBe(true);
    expect(allParts.some(p => p.type === 'tool-result')).toBe(true);
  });

  it('should keep hosted tool_search parts in response mode even without provider item ids', () => {
    const msg = makeMessage([
      {
        type: 'tool-tool_search',
        toolCallId: 'tsc_1',
        state: 'output-available',
        input: { queries: ['cache'], call_id: null },
        output: { tools: ['get_block'] },
        providerExecuted: true,
      } as ToolUIPartLike,
    ]);

    const result = aiV5UIMessagesToAIV5ModelMessages([msg], [], 'response');

    const allParts = result.flatMap(m => (typeof m.content === 'string' ? [] : m.content));
    expect(allParts.some(p => p.type === 'tool-call')).toBe(true);
  });

  it('should not affect web_search parts that replay with no provider metadata at all', () => {
    const msg = makeMessage([
      {
        type: 'tool-web_search',
        toolCallId: 'ws_1',
        state: 'output-available',
        input: { query: 'news' },
        output: { status: 'completed' },
        providerExecuted: true,
      } as ToolUIPartLike,
    ]);

    const result = aiV5UIMessagesToAIV5ModelMessages([msg], [], 'prompt');

    const allParts = result.flatMap(m => (typeof m.content === 'string' ? [] : m.content));
    const toolCall = allParts.find(p => p.type === 'tool-call');
    const toolResult = allParts.find(p => p.type === 'tool-result');
    expect(toolCall).toBeDefined();
    expect(toolResult).toBeDefined();
    expect((toolCall as { providerOptions?: unknown }).providerOptions?.['openai' as never]).toBeUndefined();
    expect((toolResult as { providerOptions?: unknown }).providerOptions?.['openai' as never]).toBeUndefined();
  });

  it('should preserve both item ids when a replayed model message merges call and result parts (input adapter)', () => {
    // A prior turn's response messages fed back as input: the assistant model
    // message carries the provider-executed call and result as separate parts,
    // each with its own Responses item id.
    const modelMessage = {
      role: 'assistant',
      content: [
        {
          type: 'tool-call',
          toolCallId: 'tsc_1',
          toolName: 'tool_search',
          input: { queries: ['cache'], call_id: null },
          providerExecuted: true,
          providerOptions: { openai: { itemId: 'tsc_1' } },
        },
        {
          type: 'tool-result',
          toolCallId: 'tsc_1',
          toolName: 'tool_search',
          output: { type: 'json', value: { tools: ['get_block'] } },
          providerExecuted: true,
          providerOptions: { openai: { itemId: 'tso_1' } },
        },
      ],
    } as AIV5Type.ModelMessage;

    const dbMessage = AIV5Adapter.fromModelMessage(modelMessage, 'input');

    const part = dbMessage.content.parts.find(p => p.type === 'tool-invocation') as
      | { providerMetadata?: Record<string, unknown>; providerExecuted?: boolean }
      | undefined;
    expect(part?.providerMetadata).toEqual({ openai: { itemId: 'tsc_1', resultItemId: 'tso_1' } });
    // Provider-executed must survive the round-trip, or the replayed result is
    // moved to a `tool` role message and re-serialized as a broken client-mode
    // tool_search_output.
    expect(part?.providerExecuted).toBe(true);
  });

  it('should produce unique item ids end-to-end through MessageList.llmPrompt', async () => {
    const messageList = new MessageList();

    const assistantMsg: MastraDBMessage = {
      id: 'msg-assistant',
      role: 'assistant',
      createdAt: new Date('2026-01-01T00:00:00.000Z'),
      content: {
        format: 2,
        parts: [
          {
            type: 'tool-invocation',
            toolInvocation: {
              state: 'result',
              toolCallId: 'tsc_1',
              toolName: 'tool_search',
              args: { queries: ['cache'], call_id: null },
              result: { tools: ['get_block'] },
            },
            providerExecuted: true,
            providerMetadata: { openai: { itemId: 'tsc_1', resultItemId: 'tso_1' } },
          } as MastraDBMessage['content']['parts'][number],
          { type: 'text', text: 'Found the tool.' },
        ],
      },
    };

    messageList.add({ id: 'msg-user', role: 'user', content: 'find a block tool' }, 'user');
    messageList.add(assistantMsg, 'response');
    messageList.add({ id: 'msg-user-2', role: 'user', content: 'now use it' }, 'user');

    const prompt = await messageList.get.all.aiV5.llmPrompt();

    const itemIds: string[] = [];
    for (const msg of prompt) {
      if (typeof msg.content === 'string') continue;
      for (const part of msg.content) {
        const openaiOptions = (part as { providerOptions?: Record<string, Record<string, unknown>> }).providerOptions
          ?.openai;
        if (typeof openaiOptions?.itemId === 'string') itemIds.push(openaiOptions.itemId);
        expect(openaiOptions?.resultItemId).toBeUndefined();
      }
    }

    expect(itemIds).toContain('tsc_1');
    expect(itemIds).toContain('tso_1');
    expect(new Set(itemIds).size).toBe(itemIds.length);
  });
});
