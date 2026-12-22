import { describe, expect, it } from 'vitest';
import type { MastraDBMessage } from '../index';
import { MessageList } from '../index';

// A message can reach a run twice with the same id, for example when its delivery timed out and was
// retried. The list keeps one copy, and draining the list for a save must return that one copy too.

const message = (text = 'hello'): MastraDBMessage => ({
  id: 'repeated',
  role: 'user',
  createdAt: new Date('2026-01-01T00:00:01.000Z'),
  content: { format: 2, parts: [{ type: 'text', text }] },
});

const ids = (messages: MastraDBMessage[]) => messages.map(m => m.id);

describe('a message added again with the same id and content', () => {
  it('is drained once when both copies are input', () => {
    const list = new MessageList();
    const first = message();
    list.add(first, 'input');
    list.add(message(), 'input');

    const visible = list.get.input.db();
    expect(ids(visible)).toEqual(['repeated']);
    expect(list.clear.input.db()).toEqual(visible);
    expect(list.get.all.db()).toEqual([]);
  });

  it('is not drained again after it was saved, however often it comes back', () => {
    const list = new MessageList();
    list.add(message(), 'input');
    list.add(list.clear.input.db(), 'memory');
    list.add(message(), 'input');
    list.add(message(), 'input');

    expect(list.clear.input.db()).toEqual([]);
    expect(ids(list.get.all.db())).toEqual(['repeated']);
  });

  it('is still saved when the first copy was only context', () => {
    const list = new MessageList();
    list.add(message(), 'context');
    list.add(message(), 'input');

    expect(ids(list.clear.input.db())).toEqual(['repeated']);
  });

  it('is drained once when the first copy is a response', () => {
    const list = new MessageList();
    list.add({ ...message(), role: 'assistant' }, 'response');
    list.add({ ...message(), role: 'assistant' }, 'input');

    expect(ids(list.drainUnsavedMessages())).toEqual(['repeated']);
  });

  it('is saved again when the listed message was changed in place after it was saved', () => {
    const list = new MessageList();
    list.add({ ...message(), role: 'assistant' }, 'memory');
    const stored = list.get.all.db()[0]!;
    stored.content.metadata = { pending: false };
    list.add(stored, 'response', { merge: false });

    expect(list.drainUnsavedMessages()).toMatchObject([{ id: 'repeated', content: { metadata: { pending: false } } }]);
  });

  it('is drained once with its new content when a later copy changed', () => {
    const list = new MessageList();
    list.add(message(), 'input');
    list.add(message(), 'input');
    list.add(message('changed'), 'input');

    const drained = list.clear.input.db();
    expect(drained).toHaveLength(1);
    expect(drained[0]!.content.parts).toMatchObject([{ type: 'text', text: 'changed' }]);
  });
});

describe('a tool message added again with the same id, call and state but another result', () => {
  const toolMessage = (result: string): MastraDBMessage => ({
    id: 'tool-message',
    role: 'assistant',
    createdAt: new Date('2026-01-01T00:00:00.000Z'),
    content: {
      format: 2,
      parts: [
        { type: 'text', text: 'looking' },
        {
          type: 'tool-invocation',
          toolInvocation: { state: 'result', toolCallId: 'call-1', toolName: 'lookup', args: { q: 'a' }, result },
        },
      ],
    },
  });

  const results = (messages: MastraDBMessage[]) =>
    messages.flatMap(m =>
      m.content.parts.map(part => (part.type === 'tool-invocation' ? (part.toolInvocation as any).result : part.type)),
    );

  it.each(['memory', 'response'] as const)('keeps and saves the later result when the first is from %s', source => {
    const list = new MessageList();
    list.add(toolMessage('secret'), source);
    list.add(message(), 'memory');
    list.add(toolMessage('redacted'), 'response');

    expect(results(list.get.all.db())).toEqual(['text', 'redacted', 'text']);
    expect(results(list.clear.response.db())).toEqual(['text', 'redacted']);
  });

  it('keeps a background result that finished after a processor copied its message', () => {
    const copyOf = (status: 'running' | 'completed', text: string) => {
      const copy = toolMessage(status);
      copy.content.parts.push({
        type: 'tool-invocation',
        toolInvocation: { state: 'result', toolCallId: 'call-2', toolName: 'lookup', args: { q: 'b' }, result: text },
      });
      copy.content.parts[1]!.providerMetadata = { mastra: { backgroundTask: { taskId: 'task-1', status } } };
      return copy;
    };
    const list = new MessageList();
    list.add(copyOf('completed', 'secret'), 'response');
    list.add(copyOf('running', 'redacted'), 'response', { merge: false });

    expect(results(list.get.all.db())).toEqual(['text', 'completed', 'redacted']);
    const [saved, ...others] = list.clear.response.db();
    expect(others).toEqual([]);
    expect(results([saved!])).toEqual(['text', 'completed', 'redacted']);
    expect(saved!.content.parts[1]!.providerMetadata).toMatchObject({
      mastra: { backgroundTask: { status: 'completed' } },
    });
  });

  it('keeps the stored result when the later copy is input, which a client can edit', () => {
    const list = new MessageList();
    list.add(toolMessage('stored'), 'memory');
    list.add(toolMessage('edited by the client'), 'input', { merge: false });

    expect(results(list.get.all.db())).toEqual(['text', 'stored']);
    expect(list.clear.input.db()).toEqual([]);
  });
});
