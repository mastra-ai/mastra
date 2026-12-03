import type { MastraDBMessage } from '@mastra/core/agent/message-list';
import type { ChunkType } from '@mastra/core/stream';
import { describe, expect, it } from 'vitest';
import { accumulateChunk } from '../lib/mastra-db/accumulator';
import { mergeReconnectHistory } from './merge-history';

// A reopened subscription gets history, then the run's `start` and every step
// not saved yet. Saved steps are trimmed from the stream, so the client cannot
// tell from the chunks alone whether it is getting the whole run or its tail.
const runId = 'run-1';
const c = (type: string, payload: Record<string, unknown> = {}, id = runId) =>
  ({ type, runId: id, from: 'AGENT', payload }) as unknown as ChunkType;
const apply = (chunks: ChunkType[], conversation: MastraDBMessage[] = []) =>
  chunks.reduce(
    (acc, chunk) =>
      accumulateChunk({ chunk, conversation: acc, metadata: { mode: 'stream', runId: (chunk as any).runId } }),
    conversation,
  );
const step = (messageId: string, textId: string, text: string) => [
  c('step-start', { messageId }),
  c('reasoning-start', { id: `r-${textId}` }),
  c('reasoning-delta', { id: `r-${textId}`, text: `thinking ${text}` }),
  c('reasoning-end', { id: `r-${textId}` }),
  c('text-start', { id: textId }),
  c('text-delta', { id: textId, text }),
  c('text-end', { id: textId }),
];
const shape = (conversation: MastraDBMessage[]) =>
  conversation.map(
    m =>
      `${m.id}:${m.content.parts
        .map(p => (p.type === 'text' ? p.text : p.type === 'reasoning' ? 'r' : p.type))
        .filter(p => p !== 'step-start')
        .join('|')}`,
  );
const user: MastraDBMessage = {
  id: 'user-1',
  role: 'user',
  createdAt: new Date('2026-11-28T00:00:00Z'),
  content: { format: 2, parts: [{ type: 'text', text: 'go' }] },
};
const start = (messageId: string) => c('start', { messageId });
const reconnect = (live: MastraDBMessage[], history: MastraDBMessage[], tail: ChunkType[]) =>
  apply(tail, mergeReconnectHistory({ conversation: live, history, runId }));

describe('reconnecting mid-run', () => {
  it('shows the run once when nothing of it is saved yet (whole run re-sent)', () => {
    const chunks = [start('A'), ...step('A', 'x1', 'first')];
    const live = apply(chunks, [user]);
    expect(shape(reconnect(live, [user], chunks))).toEqual(shape(live));
  });

  it('shows rotated messages once when the whole run is re-sent', () => {
    const chunks = [start('A'), ...step('A', 'x1', 'first'), ...step('B', 'x2', 'second')];
    const live = apply(chunks, [user]);
    expect(shape(reconnect(live, [user], chunks))).toEqual(['user-1:go', 'A:r|first', 'B:r|second']);
  });

  it('keeps saved rotated messages when only the tail is re-sent', () => {
    const saved = apply([start('A'), ...step('A', 'x1', 'first'), ...step('B', 'x2', 'second')], [user]);
    const live = apply(step('C', 'x3', 'thi'), saved);
    const after = reconnect(live, saved, [start('A'), ...step('C', 'x3', 'third')]);
    expect(shape(after)).toEqual(['user-1:go', 'A:r|first', 'B:r|second', 'C:r|third']);
  });

  it('keeps the saved steps of one message when only its tail is re-sent', () => {
    const saved = apply([start('A'), ...step('A', 'x1', 'first')], [user]);
    const live = apply(step('A', 'x2', 'sec'), saved);
    const after = reconnect(live, saved, [start('A'), ...step('A', 'x2', 'second')]);
    expect(shape(after)).toEqual(['user-1:go', 'A:r|first|r|second']);
  });

  it('keeps messages outside the history page and from other runs', () => {
    const older = apply([
      c('start', { messageId: 'old' }, 'run-0'),
      ...step('old', 'o', 'earlier').map(ch => ({ ...ch, runId: 'run-0' }) as ChunkType),
    ]);
    const chunks = [start('A'), ...step('A', 'x1', 'first')];
    const live = apply(chunks, [...older, user]);
    expect(shape(reconnect(live, [user], chunks))).toEqual(['old:r|earlier', 'user-1:go', 'A:r|first']);
  });

  it('adds messages saved while disconnected', () => {
    const signal: MastraDBMessage = { ...user, id: 'sig-1', role: 'signal' as any };
    const chunks = [start('A'), ...step('A', 'x1', 'first')];
    const live = apply(chunks, [user]);
    expect(shape(reconnect(live, [user, signal], chunks)).map(s => s.split(':')[0])).toEqual(['user-1', 'sig-1', 'A']);
  });
});

// A failed reply streamed under one id may be saved under another. The saved reply takes the streamed one's place
// rather than landing after replies that came later, and the message saying why the run failed stays right after it.
describe('reconnecting after a failed run saved under another id', () => {
  const msg = (id: string, role: 'user' | 'assistant', parts: any[], meta: Record<string, unknown> = {}) =>
    ({
      id,
      role,
      createdAt: new Date('2026-11-28T00:00:00Z'),
      content: { format: 2, parts, metadata: meta },
    }) as MastraDBMessage;
  const user1 = msg('user-1', 'user', [{ type: 'text', text: 'first' }]);
  const user2 = msg('user-2', 'user', [{ type: 'text', text: 'second' }]);
  const replyB = msg('b', 'assistant', [{ type: 'text', text: 'done' }], { runId: 'run-b' });
  const saved = msg(
    'saved-a',
    'assistant',
    [
      { type: 'text', text: 'partial' },
      { type: 'error', error: { name: 'Error', message: 'boom' } },
    ],
    { runId: 'run-a' },
  );
  const notice = msg('notice-a', 'assistant', [{ type: 'text', text: 'boom' }], { runId: 'run-a', status: 'error' });
  const streamed = msg('streamed-a', 'assistant', [{ type: 'text', text: 'partial' }], { runId: 'run-a' });

  it.each([
    ['what it wrote, then why it failed', [streamed, notice]],
    ['only why it failed', [notice]],
  ])('keeps the saved reply where the streamed one was (%s)', (_label, streamedRunA) => {
    const after = mergeReconnectHistory({
      conversation: [user1, ...streamedRunA, user2, replyB],
      history: [user1, saved, user2, replyB],
      runId: 'run-b',
    });
    expect(after.map(m => m.id)).toEqual(['user-1', 'saved-a', 'notice-a', 'user-2', 'b']);
  });
});
