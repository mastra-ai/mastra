import type { MastraDBMessage } from '@mastra/core/agent/message-list';
import type { ChunkType } from '@mastra/core/stream';
import { describe, expect, it } from 'vitest';
import { CLIENT_MESSAGE_ID_KEY } from '../lib/mastra-db';
import { accumulateChunk } from '../lib/mastra-db/accumulator';
import { isStoredChunk, mergeHistoryIntoConversation } from './merge-history';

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

// A stream opened mid-run sends again every step that hasn't finished, and leaves out the ones that were saved.
describe('opening on a reply whose steps come from both history and the stream', () => {
  const messageId = 'msg-1';
  const startedAt = 2_000;
  const step = { runId, messageId, startedAt };
  const text = (value: string, createdAt?: number) => ({ type: 'text' as const, text: value, createdAt });
  const tool = (toolCallId: string, createdAt?: number) => ({
    type: 'tool-invocation' as const,
    toolInvocation: { state: 'call' as const, toolCallId, toolName: 'refund', args: {} },
    createdAt,
  });
  const progress = (percent: number, createdAt?: number) => ({
    type: 'data-progress' as const,
    data: { percent },
    createdAt,
  });
  const reply = (parts: object[], metadata: Record<string, unknown> = {}) =>
    ({
      id: messageId,
      role: 'assistant',
      createdAt: new Date('2026-11-28T00:00:00Z'),
      // The page leaves out the time of what it builds from the stream.
      content: { format: 2, parts: JSON.parse(JSON.stringify(parts)), metadata },
    }) as MastraDBMessage;

  const textChunk = chunk('text-delta', { id: 'x1', text: 'Found' });
  const reasoningChunk = chunk('reasoning-delta', { id: 'r1', text: 'Hmm' });
  const toolChunk = chunk('tool-call', { toolCallId: 't2', toolName: 'refund', args: {} });
  const progressChunk = { ...chunk('data-progress'), data: { percent: 50 } } as unknown as ChunkType;

  describe('when history came first', () => {
    const isStored = (
      sent: ChunkType,
      parts: object[],
      sentStep: typeof step | Omit<typeof step, 'startedAt'> = step,
    ) => isStoredChunk(sent, [user, reply(parts)], sentStep);

    it('leaves out what history holds of the step', () => {
      const parts = [
        text('Looking', 1_100),
        tool('t1', 1_200),
        text('Found', 2_100),
        tool('t2', 2_100),
        progress(50, 2_200),
      ];
      const sent = [textChunk, reasoningChunk, toolChunk, progressChunk];
      expect(sent.map(c => isStored(c, parts))).toEqual([true, true, true, true]);
    });

    it('adds a step that is not stored yet, even with the words of an earlier one', () => {
      const parts = [text('Found', 1_100), tool('t1', 1_200), progress(50, 1_300)];
      const sent = [textChunk, reasoningChunk, toolChunk, progressChunk];
      expect(sent.map(c => isStored(c, parts))).toEqual([false, false, false, false]);
    });

    it("does not take an earlier step's tool call, stored again when the run went on, for the step", () => {
      expect(isStored(textChunk, [text('Looking', 1_100), tool('t1', 2_500)])).toBe(false);
    });

    it('does not take what a tool reported, stored before the step was, for the step', () => {
      expect(isStored(textChunk, [progress(10, 2_100)])).toBe(false);
      expect(isStored(progressChunk, [progress(10, 2_100)])).toBe(false);
    });

    it('goes on with a step the page itself streamed', () => {
      expect(isStored(textChunk, [text('Fou')])).toBe(false);
      expect(isStored(toolChunk, [tool('t2')])).toBe(false);
    });

    it('takes what becomes of a stored tool call', () => {
      const sent = ['tool-call-approval', 'tool-call-suspended', 'tool-result', 'tool-error'].map(type =>
        chunk(type, { toolCallId: 't2', toolName: 'refund' }),
      );
      expect(sent.map(c => isStored(c, [tool('t2', 2_100)]))).toEqual([false, false, false, false]);
    });

    it('goes by the tool call alone when the server did not say when the step started', () => {
      const parts = [text('Found', 2_100), tool('t2', 2_100)];
      const unknown = { runId, messageId };
      expect([textChunk, toolChunk].map(c => isStored(c, parts, unknown))).toEqual([false, true]);
    });
  });

  describe('when the stream came first', () => {
    const merge = (live: MastraDBMessage, stored: MastraDBMessage, streamedFrom = new Map([[messageId, startedAt]])) =>
      mergeHistoryIntoConversation({
        conversation: [live],
        history: [user, stored],
        previousHistory: [],
        latestRunId: runId,
        streamedFrom,
      });
    const shown = (conversation: MastraDBMessage[]) =>
      conversation
        .filter(({ role }) => role === 'assistant')
        .flatMap(({ content }) =>
          content.parts.map(part =>
            part.type === 'text'
              ? part.text
              : part.type === 'tool-invocation'
                ? part.toolInvocation.toolCallId
                : part.type,
          ),
        );
    const firstStep = [text('Looking', 1_100), tool('t1', 1_200)];

    it('puts the steps the stream left out above the ones it sent', () => {
      expect(shown(merge(reply([text('Found')]), reply(firstStep)))).toEqual(['Looking', 't1', 'Found']);
    });

    it('shows a step that both hold once', () => {
      const stored = reply([...firstStep, text('Found', 2_100), tool('t2', 2_100)]);
      expect(shown(merge(reply([text('Found'), tool('t2')]), stored))).toEqual(['Looking', 't1', 'Found', 't2']);
    });

    it('shows a step without a word that both hold once', () => {
      const stored = reply([...firstStep, tool('t2', 2_100)]);
      expect(shown(merge(reply([tool('t2')]), stored))).toEqual(['Looking', 't1', 't2']);
    });

    it("keeps an earlier step's tool call that was stored again when the run went on", () => {
      const stored = reply([text('Looking', 1_100), tool('t1', 2_500)]);
      expect(shown(merge(reply([text('Found')]), stored))).toEqual(['Looking', 't1', 'Found']);
    });

    it('adds them once when history is read again', () => {
      const stored = reply(firstStep);
      const [, merged] = merge(reply([text('Found')]), stored);
      expect(merge(merged!, stored)[1]).toBe(merged);
    });

    it('leaves a reply the page streamed from its first step as it is', () => {
      const live = reply([text('Found'), tool('t2')]);
      const stored = reply([{ type: 'step-start', createdAt: 1_900 }, text('Found', 2_100), tool('t2', 2_100)]);
      expect(merge(live, stored)[1]).toBe(live);
    });

    it('does not ask again for an approval the stream has moved past', () => {
      const pendingToolApprovals = { t1: { toolCallId: 't1' } };
      const stored = reply(firstStep, { pendingToolApprovals, requireApprovalMetadata: pendingToolApprovals, kept: 1 });
      const [, merged] = merge(reply([text('Found')], { mode: 'stream' }), stored);
      expect(merged?.content.metadata).toEqual({ mode: 'stream', kept: 1 });
    });

    it('keeps what the page streamed when the server did not say when its steps started', () => {
      const live = reply([text('Found')]);
      expect(merge(live, reply(firstStep), new Map())[1]).toBe(live);
    });
  });
});
