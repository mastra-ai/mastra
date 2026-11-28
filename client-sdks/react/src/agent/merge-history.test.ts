import type { MastraDBMessage } from '@mastra/core/agent/message-list';
import type { ChunkType } from '@mastra/core/stream';
import { describe, expect, it } from 'vitest';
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
