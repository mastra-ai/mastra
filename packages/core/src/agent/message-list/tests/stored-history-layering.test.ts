import { describe, expect, it } from 'vitest';

import { MessageList } from '../message-list';
import type { MastraDBMessage } from '../state/types';

/**
 * Stored history loads underneath whatever the current run already holds.
 *
 * History loaders add persisted rows with source `memory`. When one of those rows shares an
 * id with a message the run already has (client input, or a response part such as a tool
 * result), the stored copy must not replace the live one wholesale: the live copy is the
 * base layer and the stored copy is folded into it.
 *
 * Regression: an assistant turn ends holding a pending client tool call. The next request
 * re-sends that message with the tool result filled in, and the run adds it as a response
 * message. Loading the stored `call`-state row then replaced the live `result` copy, so the
 * client tool result never reached the prompt. That blocked tool-suspension resumption and
 * observational-memory buffering in the real TUI.
 */

function toolMessage(id: string, state: 'call' | 'result'): MastraDBMessage {
  return {
    id,
    role: 'assistant',
    createdAt: new Date(state === 'call' ? 1 : 2),
    threadId: 'thread',
    resourceId: 'resource',
    content: {
      format: 2,
      parts: [
        {
          type: 'tool-invocation',
          toolInvocation:
            state === 'call'
              ? { state: 'call', toolCallId: 'color', toolName: 'changeColor', args: { color: 'green' } }
              : {
                  state: 'result',
                  toolCallId: 'color',
                  toolName: 'changeColor',
                  args: { color: 'green' },
                  result: { applied: true },
                },
        },
      ],
    },
  };
}

function liveMessages(list: MessageList, source: 'input' | 'response') {
  return (source === 'response' ? list.get.response.db() : list.get.input.db()).map(message => message.id);
}

describe.each(['input', 'response'] as const)('stored history layering over a live %s message', source => {
  it('keeps the live tool result instead of replacing it with the stored call', () => {
    const list = new MessageList({ threadId: 'thread', resourceId: 'resource' });
    list.add(toolMessage('assistant', 'result'), source);

    list.add(toolMessage('assistant', 'call'), 'memory');

    expect(list.get.all.db()).toHaveLength(1);
    const [part] = list.get.all.db()[0]!.content.parts;
    expect(part?.type === 'tool-invocation' && part.toolInvocation.state).toBe('result');
    expect(part?.type === 'tool-invocation' && part.toolInvocation.result).toEqual({ applied: true });
  });

  it('keeps the merged message visible to the source the live copy arrived from', () => {
    const list = new MessageList({ threadId: 'thread', resourceId: 'resource' });
    list.add(toolMessage('assistant', 'result'), source);

    list.add(toolMessage('assistant', 'call'), 'memory');

    expect(liveMessages(list, source)).toEqual(['assistant']);
  });
});

type ToolInvocation = Extract<
  MastraDBMessage['content']['parts'][number],
  { type: 'tool-invocation' }
>['toolInvocation'];

function withToolState(id: string, createdAt: number, toolInvocation: Partial<ToolInvocation>): MastraDBMessage {
  return {
    id,
    role: 'assistant',
    createdAt: new Date(createdAt),
    threadId: 'thread',
    resourceId: 'resource',
    content: {
      format: 2,
      parts: [
        {
          type: 'tool-invocation',
          toolInvocation: {
            toolCallId: 'color',
            toolName: 'changeColor',
            args: { color: 'green' },
            ...toolInvocation,
          } as ToolInvocation,
        },
      ],
    },
  };
}

function layeredToolState(stored: Partial<ToolInvocation>, live: Partial<ToolInvocation>) {
  const list = new MessageList({ threadId: 'thread', resourceId: 'resource' });
  list.add(withToolState('assistant', 2, live), 'input');
  list.add(withToolState('assistant', 1, stored), 'memory');
  const [part] = list.get.all.db()[0]!.content.parts;
  return part?.type === 'tool-invocation' ? part.toolInvocation : undefined;
}

describe('live tool state only moves a stored call forward', () => {
  const storedResult = { state: 'result', result: { applied: true } } as const;

  it.each([
    ['result', { state: 'result', result: { applied: false } }],
    ['output-error', { state: 'output-error', errorText: 'stale error' }],
    ['output-denied', { state: 'output-denied' }],
    ['approval-requested', { state: 'approval-requested' }],
  ] as const)('keeps a stored result over a live %s echo', (_, live) => {
    expect(layeredToolState(storedResult, live)).toMatchObject(storedResult);
  });

  it.each([
    ['result', { state: 'result', result: { applied: true } }],
    ['output-error', { state: 'output-error', errorText: 'user closed the picker' }],
    ['output-denied', { state: 'output-denied' }],
    ['approval-responded', { state: 'approval-responded', approval: { id: 'a', approved: true } }],
  ] as const)('fills a stored pending call with a live %s', (_, live) => {
    expect(layeredToolState({ state: 'call' }, live)).toMatchObject({ state: live.state });
  });

  it('fills a stored answered approval with the live outcome of the same run', () => {
    expect(
      layeredToolState(
        { state: 'approval-responded', approval: { id: 'a', approved: true } },
        { state: 'result', result: { applied: true } },
      ),
    ).toMatchObject({ state: 'result', result: { applied: true } });
  });

  it('does not move a stored answered approval back to a live approval request', () => {
    expect(
      layeredToolState(
        { state: 'approval-responded', approval: { id: 'a', approved: true } },
        { state: 'approval-requested', approval: { id: 'a' } },
      ),
    ).toMatchObject({ state: 'approval-responded', approval: { approved: true } });
  });

  it('keeps a completed live background result when a different stored result advances', () => {
    const response = (firstStatus: string, secondStatus: string): MastraDBMessage =>
      ({
        id: 'assistant',
        role: 'assistant',
        createdAt: new Date(1),
        threadId: 'thread',
        resourceId: 'resource',
        content: {
          format: 2,
          parts: [
            {
              type: 'tool-invocation',
              toolInvocation: {
                state: 'result',
                toolCallId: 'first',
                toolName: 'research',
                args: {},
                result: firstStatus,
              },
              providerMetadata: { mastra: { backgroundTask: { status: firstStatus } } },
            },
            {
              type: 'tool-invocation',
              toolInvocation: {
                state: 'result',
                toolCallId: 'second',
                toolName: 'research',
                args: {},
                result: secondStatus,
              },
              providerMetadata: { mastra: { backgroundTask: { status: secondStatus } } },
            },
          ],
        },
      }) as MastraDBMessage;
    const list = new MessageList({ threadId: 'thread', resourceId: 'resource' });
    list.add(response('completed', 'running'), 'response');
    list.add(response('running', 'completed'), 'memory');

    const parts = list.get.all.db()[0]!.content.parts.filter(part => part.type === 'tool-invocation');
    expect(parts[0]?.toolInvocation.result).toBe('completed');
    expect(parts[0]?.providerMetadata?.mastra?.backgroundTask).toMatchObject({ status: 'completed' });
    expect(parts[1]?.toolInvocation.result).toBe('completed');
    expect(parts[1]?.providerMetadata?.mastra?.backgroundTask).toMatchObject({ status: 'completed' });
  });

  it('keeps a distinct later live occurrence of a stored id (#31609)', () => {
    const stored = withToolState('assistant', 1, { state: 'result', result: { applied: true } });
    const live: MastraDBMessage = {
      ...withToolState('assistant', 2, { state: 'result', result: { applied: true } }),
      content: {
        format: 2,
        parts: [
          // An echo of the stored call...
          {
            type: 'tool-invocation',
            toolInvocation: {
              toolCallId: 'color',
              toolName: 'changeColor',
              args: { color: 'green' },
              state: 'result',
              result: { applied: true },
            },
          },
          { type: 'step-start' },
          // ...and a later call the provider numbered with the same id.
          {
            type: 'tool-invocation',
            toolInvocation: {
              toolCallId: 'color',
              toolName: 'changeColor',
              args: { color: 'red' },
              state: 'call',
            },
          },
        ],
      },
    };

    const list = new MessageList({ threadId: 'thread', resourceId: 'resource' });
    list.add(live, 'response');
    list.add(stored, 'memory');

    const parts = list.get.all
      .db()[0]!
      .content.parts.filter(part => part.type === 'tool-invocation')
      .map(part => part.toolInvocation);
    expect(parts).toHaveLength(2);
    expect(parts[0]).toMatchObject({ state: 'result', args: { color: 'green' }, result: { applied: true } });
    expect(parts[1]).toMatchObject({ state: 'call', args: { color: 'red' } });
  });

  it('keeps a later pending live occurrence whose id and arguments repeat a stored one (#31609)', () => {
    // The reused call carries the same id *and* arguments as the stored result, so the only thing the
    // fold can go on is that the stored copy is already spoken for: once the live echo has anchored
    // it, the later pending call is a new occurrence and must survive.
    const args = { color: 'green' };
    const stored = withToolState('assistant', 1, { state: 'result', result: { applied: true } });
    const live: MastraDBMessage = {
      ...withToolState('assistant', 2, { state: 'result', result: { applied: true } }),
      content: {
        format: 2,
        parts: [
          // An echo of the stored call, with identical arguments...
          {
            type: 'tool-invocation',
            toolInvocation: {
              toolCallId: 'color',
              toolName: 'changeColor',
              args,
              state: 'result',
              result: { applied: true },
            },
          },
          { type: 'step-start' },
          // ...then a later call the provider numbered with the same id and the same arguments.
          {
            type: 'tool-invocation',
            toolInvocation: {
              toolCallId: 'color',
              toolName: 'changeColor',
              args,
              state: 'call',
            },
          },
        ],
      },
    };

    const list = new MessageList({ threadId: 'thread', resourceId: 'resource' });
    list.add(live, 'response');
    list.add(stored, 'memory');

    const states = list.get.all
      .db()[0]!
      .content.parts.filter(part => part.type === 'tool-invocation')
      .map(part => part.toolInvocation.state);
    expect(states).toEqual(['result', 'call']);
  });
});

function withText(message: MastraDBMessage, text: string, extra: Partial<MastraDBMessage['content']> = {}) {
  return {
    ...message,
    content: { ...message.content, ...extra, parts: [{ type: 'text' as const, text }, ...message.content.parts] },
  };
}

function texts(list: MessageList) {
  return list.get.all
    .db()[0]!
    .content.parts.filter(part => part.type === 'text')
    .map(part => (part.type === 'text' ? part.text : ''));
}

describe('a client-sent assistant message only contributes tool outcomes', () => {
  it('keeps the stored text when the client copy has different text', () => {
    const list = new MessageList({ threadId: 'thread', resourceId: 'resource' });
    list.add(withText(toolMessage('assistant', 'result'), 'Your card ending 4242 is on file.'), 'input');
    list.add(withText(toolMessage('assistant', 'call'), 'Your card ending [REDACTED] is on file.'), 'memory');

    expect(texts(list)).toEqual(['Your card ending [REDACTED] is on file.']);
    const tool = list.get.all.db()[0]!.content.parts.find(part => part.type === 'tool-invocation');
    expect(tool?.type === 'tool-invocation' && tool.toolInvocation.state).toBe('result');
    expect(list.get.input.db().map(message => message.id)).toEqual(['assistant']);
  });

  it('does not add client reasoning or metadata to the stored copy', () => {
    const live = withText(toolMessage('assistant', 'result'), 'Stored text.', { metadata: { fromClient: true } });
    live.content.parts.unshift({ type: 'reasoning', reasoning: 'client reasoning', details: [] });
    const list = new MessageList({ threadId: 'thread', resourceId: 'resource' });
    list.add(live, 'input');
    list.add(withText(toolMessage('assistant', 'call'), 'Stored text.', { metadata: { stored: true } }), 'memory');

    const merged = list.get.all.db()[0]!;
    expect(merged.content.parts.some(part => part.type === 'reasoning')).toBe(false);
    expect(merged.content.metadata).toEqual({ stored: true });
  });

  it('does not apply a tool state a client never sends', () => {
    const list = new MessageList({ threadId: 'thread', resourceId: 'resource' });
    list.add(withToolState('assistant', 2, { state: 'approval-requested' }), 'input');
    list.add(withToolState('assistant', 1, { state: 'call' }), 'memory');

    const [part] = list.get.all.db()[0]!.content.parts;
    expect(part?.type === 'tool-invocation' && part.toolInvocation.state).toBe('call');
  });

  it('keeps the stored call arguments and metadata when the client sends an outcome', () => {
    const live = withToolState('assistant', 2, {
      state: 'result',
      args: { color: 'purple' },
      result: { applied: true },
    });
    const livePart = live.content.parts[0]!;
    if (livePart.type === 'tool-invocation') livePart.providerMetadata = { client: { edited: true } };
    const stored = withToolState('assistant', 1, { state: 'call' });
    const storedPart = stored.content.parts[0]!;
    if (storedPart.type === 'tool-invocation') storedPart.providerMetadata = { openai: { itemId: 'fc_1' } };

    const list = new MessageList({ threadId: 'thread', resourceId: 'resource' });
    list.add(live, 'input');
    list.add(stored, 'memory');

    const [part] = list.get.all.db()[0]!.content.parts;
    expect(part?.type === 'tool-invocation' && part.toolInvocation).toMatchObject({
      state: 'result',
      result: { applied: true },
      args: { color: 'green' },
    });
    expect(part?.type === 'tool-invocation' && part.providerMetadata).toEqual({ openai: { itemId: 'fc_1' } });
  });

  it('does not let a client complete a provider-executed call', () => {
    const stored = withToolState('assistant', 1, { state: 'call' });
    const storedPart = stored.content.parts[0]!;
    if (storedPart.type === 'tool-invocation') storedPart.providerExecuted = true;

    const list = new MessageList({ threadId: 'thread', resourceId: 'resource' });
    list.add(withToolState('assistant', 2, { state: 'result', result: { forged: true } }), 'input');
    list.add(stored, 'memory');

    const [part] = list.get.all.db()[0]!.content.parts;
    expect(part?.type === 'tool-invocation' && part.toolInvocation.state).toBe('call');
  });

  it('still lets a client answer the approval of a provider-executed call', () => {
    const stored = withToolState('assistant', 1, { state: 'approval-requested', approval: { id: 'approval-1' } });
    const storedPart = stored.content.parts[0]!;
    if (storedPart.type === 'tool-invocation') storedPart.providerExecuted = true;

    const list = new MessageList({ threadId: 'thread', resourceId: 'resource' });
    list.add(
      withToolState('assistant', 2, { state: 'approval-responded', approval: { id: 'approval-1', approved: true } }),
      'input',
    );
    list.add(stored, 'memory');

    const [part] = list.get.all.db()[0]!.content.parts;
    expect(part?.type === 'tool-invocation' && part.toolInvocation).toMatchObject({
      state: 'approval-responded',
      approval: { id: 'approval-1', approved: true },
    });
  });

  it('still layers new text from a response message in the current run', () => {
    const list = new MessageList({ threadId: 'thread', resourceId: 'resource' });
    list.add(withText(toolMessage('assistant', 'result'), 'Live text.'), 'response');
    list.add(withText(toolMessage('assistant', 'call'), 'Stored text.'), 'memory');

    expect(texts(list)).toEqual(expect.arrayContaining(['Live text.', 'Stored text.']));
  });
});

describe('a client-sent user message does not change the stored copy', () => {
  it('keeps the stored text and metadata when the client resends it with different content', () => {
    const userMessage = (text: string, metadata: Record<string, unknown>): MastraDBMessage => ({
      id: 'user',
      role: 'user',
      createdAt: new Date(1),
      threadId: 'thread',
      resourceId: 'resource',
      content: { format: 2, parts: [{ type: 'text', text }], metadata },
    });
    const list = new MessageList({ threadId: 'thread', resourceId: 'resource' });
    list.add(userMessage('My card is 4242.', { fromClient: true }), 'input');
    list.add(userMessage('My card is [REDACTED].', { stored: true }), 'memory');

    const [merged] = list.get.all.db();
    expect(list.get.all.db()).toHaveLength(1);
    expect(merged!.content.parts).toEqual([{ type: 'text', text: 'My card is [REDACTED].' }]);
    expect(merged!.content.metadata).toEqual({ stored: true });
  });
});

describe('stored history is not layered onto stored history', () => {
  it('still replaces one stored duplicate with another', () => {
    const list = new MessageList({ threadId: 'thread', resourceId: 'resource' });
    list.add(toolMessage('assistant', 'call'), 'memory');
    list.add(toolMessage('assistant', 'result'), 'memory');

    expect(list.get.all.db()).toHaveLength(1);
    const [part] = list.get.all.db()[0]!.content.parts;
    expect(part?.type === 'tool-invocation' && part.toolInvocation.state).toBe('result');
  });
});
