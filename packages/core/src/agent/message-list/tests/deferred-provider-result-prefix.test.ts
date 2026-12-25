import { describe, expect, it } from 'vitest';
import type { MastraDBMessage } from '../index';
import { MessageList } from '../index';

// #33189: a deferred provider-executed result (Anthropic web_search called beside a
// client tool) arrives in step N+1. Merging it into the step-N call must not rewrite
// the prompt that was already sent, or Anthropic prompt caching misses from there on.

const webSearchCall = {
  type: 'tool-invocation' as const,
  toolInvocation: {
    state: 'call' as const,
    toolCallId: 'srvtoolu_01',
    toolName: 'web_search',
    args: { query: 'mastra' },
  },
  providerExecuted: true,
};

const lookupResult = {
  type: 'tool-invocation' as const,
  toolInvocation: {
    state: 'result' as const,
    toolCallId: 'toolu_lookup',
    toolName: 'lookup',
    args: { id: 1 },
    result: { found: true },
  },
};

// Mastra's own `providerOptions.mastra` bookkeeping is never sent to Anthropic.
function wireView(messages: unknown) {
  return JSON.parse(JSON.stringify(messages), (key, value) => {
    if (key !== 'providerOptions' || !value || typeof value !== 'object') return value;
    const { mastra: _mastra, ...rest } = value;
    return Object.keys(rest).length ? rest : undefined;
  });
}

function runDeferredSearch(toolOrder: 'provider-first' | 'client-first') {
  const list = new MessageList({ threadId: 't', resourceId: 'r' });
  list.add({ role: 'user', content: 'search and look up' }, 'input');

  const stepN: MastraDBMessage = {
    id: 'assistant-1',
    role: 'assistant',
    createdAt: new Date(),
    content: {
      format: 2,
      parts: [
        { type: 'step-start' },
        ...(toolOrder === 'provider-first' ? [webSearchCall, lookupResult] : [lookupResult, webSearchCall]),
      ],
    },
  };
  list.add(stepN, 'response');

  const secondRequest = wireView(list.get.all.aiV5.prompt()) as ReturnType<typeof list.get.all.aiV5.prompt>;

  // Step N+1: the provider streams the deferred web_search result, then text.
  list.updateToolInvocation({
    type: 'tool-invocation',
    toolInvocation: {
      state: 'result',
      toolCallId: 'srvtoolu_01',
      toolName: 'web_search',
      args: { query: 'mastra' },
      result: [{ url: 'https://mastra.ai', title: 'Mastra' }],
    },
    providerExecuted: true,
  });
  list.add(
    {
      id: 'assistant-2',
      role: 'assistant',
      createdAt: new Date(),
      content: { format: 2, parts: [{ type: 'step-start' }, { type: 'text', text: 'Here is what I found.' }] },
    },
    'response',
  );

  const thirdRequest = wireView(list.get.all.aiV5.prompt()) as ReturnType<typeof list.get.all.aiV5.prompt>;
  return { secondRequest, thirdRequest };
}

describe('deferred provider tool result prompt prefix (#33189)', () => {
  it.each(['provider-first', 'client-first'] as const)(
    'appends the deferred result instead of rewriting the sent prefix (%s)',
    order => {
      const { secondRequest, thirdRequest } = runDeferredSearch(order);

      expect(thirdRequest.slice(0, secondRequest.length)).toEqual(secondRequest);

      const appended = thirdRequest.slice(secondRequest.length);
      expect(appended).toHaveLength(1);
      expect(appended[0]).toMatchObject({
        role: 'assistant',
        content: [
          { type: 'tool-result', toolCallId: 'srvtoolu_01', toolName: 'web_search' },
          { type: 'text', text: 'Here is what I found.' },
        ],
      });

      const webSearchCalls = thirdRequest.flatMap(m =>
        Array.isArray(m.content)
          ? m.content.filter(
              (p: { type: string; toolCallId?: string }) => p.type === 'tool-call' && p.toolCallId === 'srvtoolu_01',
            )
          : [],
      );
      expect(webSearchCalls).toHaveLength(1);
    },
  );
});
