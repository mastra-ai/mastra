import type { MastraDBMessage, MastraMessagePart } from '@mastra/core/agent/message-list';
import { describe, expect, it } from 'vitest';
import { withContextSignalsInReplies } from '../context-signals';

const message = (
  id: string,
  role: MastraDBMessage['role'],
  parts: MastraMessagePart[],
  metadata: MastraDBMessage['content']['metadata'] = {},
): MastraDBMessage => ({
  id,
  role,
  createdAt: new Date('2026-12-09T21:00:00.000Z'),
  threadId: 'thread-1',
  resourceId: 'user-1',
  content: { format: 2, parts, metadata },
});

type SignalMetadata = { state?: { id: string; mode: 'snapshot' | 'delta' }; value?: { tasks: [] } };
const signal = (id: string, type: string, tagName: string, text: string, metadata: SignalMetadata = {}) =>
  message(id, 'signal', [{ type: 'text', text }], { signal: { id, type, tagName, metadata } });

const scopes = signal('s1', 'state', 'knowledge-scopes', 'Your session has access to: org', {
  state: { id: 'knowledge-scopes', mode: 'snapshot' },
});
const pinned = signal('s2', 'state', 'pinned-knowledge', 'Pinned', {
  state: { id: 'pinned-knowledge', mode: 'snapshot' },
});
const user = message('u1', 'user', [{ type: 'text', text: 'Post APPROVAL-SNAP-1' }]);
const sqlCall: MastraMessagePart = {
  type: 'tool-invocation',
  toolInvocation: {
    state: 'result',
    toolCallId: 'call-1',
    toolName: 'slack_send_message',
    args: {},
    result: { ok: true },
  },
};
const reply = message('a1', 'assistant', [sqlCall, { type: 'text', text: 'Posted.' }], { runId: 'run-1' });

const partTypes = (shown: MastraDBMessage | undefined) => shown?.content.parts.map(part => part.type);

describe('withContextSignalsInReplies', () => {
  it('draws the context signals that lead into a reply as its first rows, in order, keeping the reply whole', () => {
    const [first, second, ...rest] = withContextSignalsInReplies([user, scopes, pinned, reply]);

    expect(first).toBe(user);
    expect(rest).toEqual([]);
    expect(second?.id).toBe('a1');
    expect(second?.content.metadata).toEqual({ runId: 'run-1' });
    expect(partTypes(second)).toEqual(['data-signal', 'data-signal', 'tool-invocation', 'text']);
    expect(second?.content.parts[0]).toMatchObject({ data: { id: 's1', type: 'state', tagName: 'knowledge-scopes' } });
  });

  it('keeps a signal with no reply after it as its own row, with no text a copy could pick up', () => {
    const shown = withContextSignalsInReplies([user, scopes]);

    expect(shown[1]).toMatchObject({ id: 's1', role: 'assistant' });
    expect(partTypes(shown[1])).toEqual(['data-signal']);
  });

  it('never carries a signal across a user message or past another kind of signal', () => {
    const reminder = signal('r1', 'reactive', 'system-reminder', 'Remember');
    const later = message('u2', 'user', [{ type: 'text', text: 'Again' }]);

    const shown = withContextSignalsInReplies([scopes, later, reply, pinned, reminder, reply]);

    expect(shown.map(m => [m.id, m.role])).toEqual([
      ['s1', 'assistant'],
      ['u2', 'user'],
      ['a1', 'assistant'],
      ['s2', 'assistant'],
      ['r1', 'signal'],
      ['a1', 'assistant'],
    ]);
    expect(shown[2]).toBe(reply);
    expect(shown[4]).toBe(reminder);
  });

  it('leaves user signals, task lists and the messages passed in untouched', () => {
    const userSignal = signal('us1', 'user', 'user', 'Hi');
    const tasks = signal('t1', 'state', 'current-task-list', '', {
      state: { id: 'tasks', mode: 'snapshot' },
      value: { tasks: [] },
    });
    const before = structuredClone([userSignal, tasks, scopes, reply]);

    const shown = withContextSignalsInReplies([userSignal, tasks, scopes, reply]);

    expect(shown[0]).toBe(userSignal);
    expect(shown[1]).toBe(tasks);
    expect([userSignal, tasks, scopes, reply]).toEqual(before);
  });

  it('hands a settled reply back as the same object while a later one streams', () => {
    const first = withContextSignalsInReplies([user, scopes, reply]);
    const next = withContextSignalsInReplies([
      user,
      scopes,
      reply,
      message('u2', 'user', [{ type: 'text', text: 'More' }]),
    ]);

    expect(next[1]).toBe(first[1]);
  });
});
