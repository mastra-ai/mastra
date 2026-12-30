import { describe, expect, it, vi } from 'vitest';
import type { MastraDBMessage } from '../../agent';
import { MessageList } from '../../agent';
import type { MemoryStorage } from '../../storage';
import { MemoryInputFilter } from './memory-input-filter';

function message(
  id: string,
  role: MastraDBMessage['role'],
  parts: MastraDBMessage['content']['parts'],
): MastraDBMessage {
  return {
    id,
    role,
    createdAt: new Date(`2026-01-01T00:00:0${id.length}Z`),
    threadId: 'thread',
    resourceId: 'resource',
    content: { format: 2, parts },
  };
}

function setup(storedMessages: MastraDBMessage[], retainFullInput = false) {
  const listMessages = vi.fn(
    async ({ page, perPage, orderBy, filter }: Parameters<MemoryStorage['listMessages']>[0]) => {
      const start = filter?.dateRange?.start;
      const rows = storedMessages.filter(row => !start || row.createdAt >= new Date(start));
      if (orderBy?.direction === 'DESC') rows.reverse();
      const size = perPage || rows.length;
      const offset = (page ?? 0) * size;
      return { messages: rows.slice(offset, offset + size), hasMore: offset + size < rows.length };
    },
  );
  const listMessagesById = vi.fn(async ({ messageIds }: { messageIds: string[] }) => ({
    messages: storedMessages.filter(message => messageIds.includes(message.id)),
  }));
  const processor = new MemoryInputFilter({
    storage: { listMessages, listMessagesById } as unknown as MemoryStorage,
    retainFullInput,
  });
  const messageList = new MessageList({ threadId: 'thread', resourceId: 'resource' });
  return { listMessages, listMessagesById, messageList, processor };
}

async function process(processor: MemoryInputFilter, messageList: MessageList) {
  return processor.processInput({
    messages: messageList.get.input.db(),
    messageList,
    abort: reason => {
      throw new Error(reason);
    },
  });
}

describe('MemoryInputFilter', () => {
  it('keeps only user messages after the last assistant for an existing thread', async () => {
    const { messageList, processor } = setup([message('stored', 'assistant', [{ type: 'text', text: 'stored' }])]);
    messageList.add(
      [
        message('u1', 'user', [{ type: 'text', text: 'old' }]),
        message('a1', 'assistant', [{ type: 'text', text: 'answer' }]),
        message('u2', 'user', [{ type: 'text', text: 'new' }]),
      ],
      'input',
    );

    await process(processor, messageList);

    expect(messageList.get.input.db().map(item => item.id)).toEqual(['u2']);
  });

  it('keeps only trailing tool results for an assistant continuation', async () => {
    const { messageList, processor } = setup([message('stored', 'assistant', [{ type: 'text', text: 'stored' }])]);
    messageList.add(
      message('assistant', 'assistant', [
        { type: 'text', text: 'calling' },
        {
          type: 'tool-invocation',
          toolInvocation: { state: 'result', toolCallId: 'call', toolName: 'tool', args: {}, result: 'done' },
        },
      ]),
      'input',
    );

    await process(processor, messageList);

    expect(messageList.get.input.db()[0]?.content.parts).toMatchObject([
      {
        type: 'tool-invocation',
        toolInvocation: { state: 'result', toolCallId: 'call', toolName: 'tool', args: {}, result: 'done' },
      },
    ]);
  });

  it('clears assistant echoes without new tool results for an existing thread', async () => {
    const { messageList, processor } = setup([
      message('stored', 'assistant', [{ type: 'text', text: 'stored' }]),
      message('a1', 'assistant', [{ type: 'text', text: 'echo' }]),
    ]);
    messageList.add(message('a1', 'assistant', [{ type: 'text', text: 'echo' }]), 'input');

    await process(processor, messageList);

    expect(messageList.get.input.db()).toEqual([]);
  });

  it('preserves a result-less assistant message that is not in storage', async () => {
    const { messageList, processor } = setup([message('stored', 'assistant', [{ type: 'text', text: 'stored' }])]);
    messageList.add(
      message('routing', 'assistant', [{ type: 'text', text: 'You will be calling just *one* primitive at a time' }]),
      'input',
    );

    await process(processor, messageList);

    expect(messageList.get.input.db().map(item => item.id)).toEqual(['routing']);
  });

  it('preserves full input for an empty thread while stripping assistant provider metadata', async () => {
    const { messageList, processor } = setup([]);
    messageList.add(
      [
        message('u1', 'user', [{ type: 'text', text: 'question' }]),
        message('a1', 'assistant', [
          { type: 'reasoning', text: 'thought', providerMetadata: { openai: { itemId: 'rs_1' } } },
          { type: 'text', text: 'answer', providerMetadata: { openai: { itemId: 'msg_1' } } },
          {
            type: 'tool-invocation',
            toolInvocation: { state: 'result', toolCallId: 'call', toolName: 'tool', args: {}, result: 'done' },
            providerMetadata: { openai: { itemId: 'tool_1' } },
          },
        ]),
      ],
      'input',
    );

    await process(processor, messageList);

    const parts = messageList.get.input.db()[1]?.content.parts ?? [];
    expect(parts[0]).not.toHaveProperty('providerMetadata');
    expect(parts[1]).not.toHaveProperty('providerMetadata');
    expect(parts[2]).toHaveProperty('providerMetadata');
  });

  it('avoids storage lookup when the input is already an all-new user tail', async () => {
    const { listMessages, messageList, processor } = setup([]);
    messageList.add(message('u1', 'user', [{ type: 'text', text: 'new' }]), 'input');

    await process(processor, messageList);

    expect(listMessages).not.toHaveBeenCalled();
  });

  it('preserves non-conversation input such as signals', async () => {
    const { listMessages, messageList, processor } = setup([
      message('stored', 'assistant', [{ type: 'text', text: 'stored' }]),
    ]);
    messageList.add(message('signal', 'signal', [{ type: 'text', text: 'event' }]), 'input');

    await process(processor, messageList);

    expect(messageList.get.input.db().map(item => item.id)).toEqual(['signal']);
    expect(listMessages).not.toHaveBeenCalled();
  });

  it('keeps the whole input when retainFullInput is set, even with stored history', async () => {
    const { listMessages, listMessagesById, messageList, processor } = setup(
      [message('stored', 'assistant', [{ type: 'text', text: 'stored' }])],
      true,
    );
    // The replay shape a caller assembles itself: stored conversation plus the live turn.
    // Without the flag this trims back to ['u2'].
    messageList.add(
      [
        message('u1', 'user', [{ type: 'text', text: 'old' }]),
        message('a1', 'assistant', [{ type: 'text', text: 'answer' }]),
        message('u2', 'user', [{ type: 'text', text: 'new' }]),
      ],
      'input',
    );

    await process(processor, messageList);

    expect(messageList.get.input.db().map(item => item.id)).toEqual(['u1', 'a1', 'u2']);
    expect(listMessages).not.toHaveBeenCalled();
    expect(listMessagesById).not.toHaveBeenCalled();
  });

  it('keeps the whole input when retainFullInput is set, without stripping provider metadata', async () => {
    const { messageList, processor } = setup([], true);
    messageList.add(
      [
        message('u1', 'user', [{ type: 'text', text: 'question' }]),
        message('a1', 'assistant', [
          { type: 'reasoning', text: 'thought', providerMetadata: { openai: { itemId: 'rs_1' } } },
          { type: 'text', text: 'answer', providerMetadata: { openai: { itemId: 'msg_1' } } },
        ]),
      ],
      'input',
    );

    await process(processor, messageList);

    const parts = messageList.get.input.db()[1]?.content.parts ?? [];
    expect(parts[0]).toHaveProperty('providerMetadata', { openai: { itemId: 'rs_1' } });
    expect(parts[1]).toHaveProperty('providerMetadata', { openai: { itemId: 'msg_1' } });
  });

  describe.each([
    ['result', { state: 'result', result: 'done' }],
    ['output-error', { state: 'output-error', errorText: 'failed' }],
    ['output-denied', { state: 'output-denied' }],
    ['approval-responded', { state: 'approval-responded', approval: { id: 'approval', approved: true } }],
  ] as const)('client %s update', (_, update) => {
    const toolPart = (toolInvocation: Record<string, unknown>) =>
      ({
        type: 'tool-invocation',
        toolInvocation: { toolCallId: 'call', toolName: 'tool', args: {}, ...toolInvocation },
      }) as MastraDBMessage['content']['parts'][number];
    const storedPending = message('a1', 'assistant', [{ type: 'text', text: 'calling' }, toolPart({ state: 'call' })]);

    it('is kept from a trailing assistant message', async () => {
      const { messageList, processor } = setup([storedPending]);
      messageList.add(message('a1', 'assistant', [{ type: 'text', text: 'calling' }, toolPart(update)]), 'input');

      await process(processor, messageList);

      expect(messageList.get.input.db()[0]?.content.parts).toMatchObject([
        { type: 'text', text: 'calling' },
        { toolInvocation: update },
      ]);
    });

    it('is kept from the assistant message before a new user message when the stored call is pending', async () => {
      const { messageList, processor } = setup([storedPending]);
      messageList.add(
        [
          message('a1', 'assistant', [{ type: 'text', text: 'calling' }, toolPart(update)]),
          message('u2', 'user', [{ type: 'text', text: 'next' }]),
        ],
        'input',
      );

      await process(processor, messageList);

      const retained = messageList.get.input.db();
      expect(retained.map(item => item.id)).toEqual(['a1', 'u2']);
      expect(retained[0]?.content.parts).toMatchObject([{ type: 'text', text: 'calling' }, { toolInvocation: update }]);
    });

    it('is dropped before a new user message when the stored call already finished', async () => {
      const { messageList, processor } = setup([
        message('a1', 'assistant', [toolPart({ state: 'result', result: 'server' })]),
      ]);
      messageList.add(
        [message('a1', 'assistant', [toolPart(update)]), message('u2', 'user', [{ type: 'text', text: 'next' }])],
        'input',
      );

      await process(processor, messageList);

      expect(messageList.get.input.db().map(item => item.id)).toEqual(['u2']);
    });

    it('is dropped before a new user message when the assistant id is not stored', async () => {
      const { listMessagesById, messageList, processor } = setup([storedPending]);
      messageList.add(
        [message('f1', 'assistant', [toolPart(update)]), message('u2', 'user', [{ type: 'text', text: 'next' }])],
        'input',
      );

      await process(processor, messageList);

      expect(listMessagesById).toHaveBeenCalledWith({ messageIds: ['f1'] });
      expect(messageList.get.input.db().map(item => item.id)).toEqual(['u2']);
    });
  });

  describe('routing client results', () => {
    const reply = message('a1', 'assistant', [{ type: 'text', text: 'first' }]);
    const pending = message('a2', 'assistant', [
      { type: 'tool-invocation', toolInvocation: { state: 'call', toolCallId: 'client', toolName: 'card', args: {} } },
    ]);
    const answer = message('a1', 'assistant', [
      {
        type: 'tool-invocation',
        toolInvocation: { state: 'result', toolCallId: 'client', toolName: 'card', args: {}, result: 'shown' },
      },
    ]);
    const next = message('u2', 'user', [{ type: 'text', text: 'next' }]);
    const fillers = Array.from({ length: 150 }, (_, index) => ({ ...reply, id: `row-${index}` }));

    it('finds a split call on another page even when the user and reply share a timestamp', async () => {
      const { processor, messageList, listMessages } = setup([next, reply, ...fillers.slice(0, 40), pending]);
      messageList.add([answer, { ...next, id: 'new' }], 'input');
      await process(processor, messageList);
      expect(messageList.get.input.db().map(row => row.id)).toEqual(['a2', 'new']);
      expect(listMessages).toHaveBeenCalledTimes(3);
    });
    it('stops at the next user even when all timestamps tie', async () => {
      const { processor, messageList, listMessages } = setup([reply, next, ...fillers, pending]);
      messageList.add(answer, 'input');
      await process(processor, messageList);
      expect(messageList.get.input.db()).toEqual([]);
      expect(listMessages).toHaveBeenCalledTimes(2);
    });
    it.each([{ threadId: 'other' }, { resourceId: 'other' }])('refuses a foreign row %o', async changes => {
      const { processor, messageList } = setup([{ ...pending, ...changes }, reply]);
      messageList.add({ ...answer, id: pending.id }, 'input');
      await process(processor, messageList);
      expect(messageList.get.input.db()).toEqual([]);
    });
    it('drops an already settled outcome even under a fresh id', async () => {
      const { processor, messageList } = setup([answer, next]);
      messageList.add({ ...answer, id: 'fresh' }, 'input');
      await process(processor, messageList);
      expect(messageList.get.input.db()).toEqual([]);
    });
    it('keeps an unmatched standalone result when the backward scan reaches its limit', async () => {
      const { processor, messageList, listMessages } = setup([pending, ...fillers]);
      messageList.add({ ...answer, id: 'fresh' }, 'input');
      await process(processor, messageList);
      expect(messageList.get.input.db().map(row => row.id)).toEqual(['fresh']);
      expect(listMessages.mock.calls.map(([query]) => query.perPage)).toEqual([1, 32, 32, 32, 32]);
    });
  });

  it('does not look up the assistant before a new user message when it carries no tool updates', async () => {
    const { listMessagesById, messageList, processor } = setup([
      message('stored', 'assistant', [{ type: 'text', text: 'stored' }]),
    ]);
    messageList.add(
      [
        message('a1', 'assistant', [{ type: 'text', text: 'answer' }]),
        message('u2', 'user', [{ type: 'text', text: 'new' }]),
      ],
      'input',
    );

    await process(processor, messageList);

    expect(listMessagesById).not.toHaveBeenCalled();
  });
});
