import type { MastraDBMessage } from '@mastra/core/agent/message-list';
import type { ChunkType } from '@mastra/core/stream';
import { describe, expect, it } from 'vitest';
import { CLIENT_MESSAGE_ID_KEY } from '../lib/mastra-db';
import { accumulateChunk } from '../lib/mastra-db/accumulator';
import { mergeHistoryIntoConversation } from './merge-history';

const runId = 'run-1';
const chunk = (type: string, payload: Record<string, unknown> = {}) =>
  ({ type, runId, from: 'AGENT', payload }) as unknown as ChunkType;

// The run is in flight, so nothing of it is stored yet; a resubscribe gets all of it again.
const run: ChunkType[] = [
  chunk('start', { messageId: 'msg-1' }),
  chunk('step-start', { messageId: 'msg-1' }),
  chunk('reasoning-start', { id: 'r1' }),
  chunk('reasoning-delta', { id: 'r1', text: 'Key finding' }),
  chunk('reasoning-end', { id: 'r1' }),
  chunk('tool-call', { toolCallId: 't1', toolName: 'knowledge_search', args: {} }),
  chunk('tool-result', { toolCallId: 't1', toolName: 'knowledge_search', result: {} }),
  chunk('text-start', { id: 'x1' }),
  chunk('text-delta', { id: 'x1', text: 'One flag before I dispatch' }),
  chunk('text-end', { id: 'x1' }),
];

const user: MastraDBMessage = {
  id: 'user-1',
  role: 'user',
  createdAt: new Date('2026-11-28T00:00:00Z'),
  content: { format: 2, parts: [{ type: 'text', text: 'plan these' }] },
};

const apply = (chunks: ChunkType[], conversation: MastraDBMessage[]) =>
  chunks.reduce(
    (acc, c) => accumulateChunk({ chunk: c, conversation: acc, metadata: { mode: 'stream', runId } }),
    conversation,
  );

const parts = (conversation: MastraDBMessage[]) =>
  conversation.flatMap(m =>
    m.content.parts.map(p =>
      p.type === 'reasoning' ? `reasoning:${(p as any).reasoning}` : p.type === 'text' ? `${m.role}:${p.text}` : p.type,
    ),
  );

describe('resubscribing mid-run', () => {
  it('shows the in-flight answer once when the run is re-sent after history', () => {
    const live = apply(run, [user]);
    const merged = mergeHistoryIntoConversation({
      conversation: live,
      history: [user],
      previousHistory: [user],
      activeRunId: runId,
    });
    expect(parts(apply(run, merged))).toEqual(parts(live));
  });

  it('keeps an optimistic user message that is not stored yet', () => {
    const pending: MastraDBMessage = { ...user, id: 'user-2' };
    const merged = mergeHistoryIntoConversation({
      conversation: [user, pending],
      history: [user],
      previousHistory: [user],
    });
    expect(merged.map(m => m.id)).toEqual(['user-1', 'user-2']);
  });
});

// A phone that lost its network while a reply failed, and came back once another reply had started: what the page
// showed of the failed reply was never stored. Left after all of history, it took the newer reply's text.
describe('opening on history after a run ended unstored while the page could not follow it', () => {
  const message = (id: string, role: 'user' | 'assistant', extra: Record<string, unknown> = {}): MastraDBMessage => ({
    id,
    role,
    createdAt: new Date('2026-11-28T00:00:00Z'),
    content: { format: 2, parts: [{ type: 'text', text: id }], metadata: extra },
  });
  const streamed = message('msg-1', 'assistant', { mode: 'stream', runId: 'run-1' });
  const question = message('question-2', 'user');
  const reply = message('msg-2', 'assistant');
  const merge = (
    conversation: MastraDBMessage[],
    history: MastraDBMessage[],
    { latestRunId }: { latestRunId?: string } = { latestRunId: 'run-2' },
  ) => mergeHistoryIntoConversation({ conversation, history, previousHistory: [user], latestRunId }).map(m => m.id);

  it('keeps what the page streamed of it above what was stored since', () => {
    expect(merge([user, streamed], [user, question, reply])).toEqual(['user-1', 'msg-1', 'question-2', 'msg-2']);
  });

  it('keeps it under the message it came after when the page holds messages stored after it', () => {
    expect(merge([user, streamed, question], [user, question, reply])).toEqual([
      'user-1',
      'msg-1',
      'question-2',
      'msg-2',
    ]);
  });

  it('keeps it under the message it came after when that one was stored under another id', () => {
    const sent = message('pending-1', 'user', { [CLIENT_MESSAGE_ID_KEY]: 'client-1' });
    const storedSent = message('user-9', 'user', { signal: { metadata: { [CLIENT_MESSAGE_ID_KEY]: 'client-1' } } });
    expect(merge([user, sent, streamed], [user, storedSent, question, reply])).toEqual([
      'user-1',
      'user-9',
      'msg-1',
      'question-2',
      'msg-2',
    ]);
  });

  it('puts it first when the page holds nothing stored before it', () => {
    expect(merge([streamed], [question, reply])).toEqual(['msg-1', 'question-2', 'msg-2']);
  });

  it('keeps why it failed under what it wrote', () => {
    const failure = message('error-1', 'assistant', { mode: 'stream', runId: 'run-1', status: 'error' });
    expect(merge([user, streamed, failure], [user, question, reply])).toEqual([
      'user-1',
      'msg-1',
      'error-1',
      'question-2',
      'msg-2',
    ]);
  });

  it('keeps what the latest run wrote that is not stored yet below everything stored', () => {
    const streaming = message('msg-3', 'assistant', { mode: 'stream', runId: 'run-2' });
    expect(merge([user, streaming], [user, question, reply])).toEqual(['user-1', 'question-2', 'msg-2', 'msg-3']);
  });

  it('leaves what the page holds unstored below everything stored when it follows no run', () => {
    expect(merge([user, streamed], [user, question, reply], {})).toEqual(['user-1', 'question-2', 'msg-2', 'msg-1']);
  });

  it('keeps it under the message it came after when messages the server does not hold come between them', () => {
    const local = message('local-1', 'user');
    expect(merge([user, local, streamed], [user, question, reply])).toEqual([
      'user-1',
      'msg-1',
      'question-2',
      'msg-2',
      'local-1',
    ]);
  });

  it('keeps a message of no run below everything stored', () => {
    const notice = message('notice-1', 'assistant');
    expect(merge([user, notice], [user, question, reply])).toEqual(['user-1', 'question-2', 'msg-2', 'notice-1']);
  });

  it('keeps a message the page is still sending below everything stored, whichever run it was sent during', () => {
    const sending = message('user-3', 'user', { mode: 'stream', runId: 'run-1' });
    expect(merge([user, streamed, sending], [user, question, reply])).toEqual([
      'user-1',
      'msg-1',
      'question-2',
      'msg-2',
      'user-3',
    ]);
  });
});
