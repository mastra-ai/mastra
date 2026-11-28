import type { ChunkType } from '@mastra/core/stream';
import { describe, expect, it } from 'vitest';
import { accumulateChunk } from './accumulator';

// A thread subscription that reopens mid-run (ask-user pause, reconnect) gets the
// run's buffered chunks again from the start, on top of what is already rendered.
const runId = 'run-1';
const c = (type: string, payload: Record<string, unknown> = {}) =>
  ({ type, runId, from: 'AGENT', payload }) as unknown as ChunkType;

const run: ChunkType[] = [
  c('start', { messageId: 'msg-1' }),
  c('step-start', { messageId: 'msg-1' }),
  c('reasoning-start', { id: 'r1' }),
  c('reasoning-delta', { id: 'r1', text: 'Key finding' }),
  c('reasoning-end', { id: 'r1' }),
  c('tool-call', { toolCallId: 't1', toolName: 'knowledge_search', args: { q: '31721' } }),
  c('tool-result', { toolCallId: 't1', toolName: 'knowledge_search', result: { ok: true } }),
  c('text-start', { id: 'x1' }),
  c('text-delta', { id: 'x1', text: 'One flag before I dispatch' }),
  c('text-end', { id: 'x1' }),
];

const apply = (chunks: ChunkType[], conversation = [] as ReturnType<typeof accumulateChunk>) =>
  chunks.reduce(
    (acc, chunk) => accumulateChunk({ chunk, conversation: acc, metadata: { mode: 'stream', runId } }),
    conversation,
  );

const summary = (conversation: ReturnType<typeof accumulateChunk>) =>
  conversation.flatMap(m =>
    m.content.parts.map(p =>
      p.type === 'reasoning'
        ? `reasoning:${(p as any).reasoning}`
        : p.type === 'text'
          ? `text:${(p as any).text}`
          : p.type,
    ),
  );

describe('replayed run chunks', () => {
  it('builds the message once from a single pass', () => {
    expect(summary(apply(run))).toEqual(
      expect.arrayContaining(['reasoning:Key finding', 'text:One flag before I dispatch']),
    );
  });

  it('does not duplicate parts when the run is replayed onto the rendered message', () => {
    const once = summary(apply(run));
    const replayed = summary(apply(run, apply(run)));
    expect(replayed).toEqual(once);
  });
});

describe('replayed run with a rotated message id', () => {
  const rotated: ChunkType[] = [
    c('start', { messageId: 'msg-a' }),
    c('step-start', { messageId: 'msg-a' }),
    c('text-start', { id: 'x1' }),
    c('text-delta', { id: 'x1', text: 'first' }),
    c('text-end', { id: 'x1' }),
    c('step-start', { messageId: 'msg-b' }),
    c('text-start', { id: 'x2' }),
    c('text-delta', { id: 'x2', text: 'second' }),
    c('text-end', { id: 'x2' }),
  ];
  const shape = (conversation: ReturnType<typeof accumulateChunk>) =>
    conversation.map(m => `${m.id}:${summary([m]).join('|')}`);

  it('rebuilds each message of the run once', () => {
    const once = shape(apply(rotated));
    expect(once).toEqual(['msg-a:text:first', 'msg-b:text:second']);
    expect(shape(apply(rotated, apply(rotated)))).toEqual(once);
  });

  it('keeps messages from other runs', () => {
    const other = { ...c('start', { messageId: 'msg-other' }), runId: 'run-0' } as ChunkType;
    const before = accumulateChunk({ chunk: other, conversation: [], metadata: { mode: 'stream', runId: 'run-0' } });
    expect(shape(apply(rotated, apply(rotated, before))).map(s => s.split(':')[0])).toEqual([
      'msg-other',
      'msg-a',
      'msg-b',
    ]);
  });
});
