import type { MastraDBMessage } from '@mastra/core/agent/message-list';
import type { ChunkType } from '@mastra/core/stream';
import { describe, expect, it } from 'vitest';
import { accumulateChunk } from './accumulator';

// Live rows must match the rows core stores for the same run, so the transcript
// does not move when history replaces the live view. Each chunk is applied the
// way `useChat` does: with the chunk's run id as row metadata.

const RUN = 'run-1';

type Raw = { type: string; runId?: string; payload?: Record<string, unknown>; data?: unknown };

const c = (type: string, rest: Omit<Raw, 'type'> = {}): ChunkType =>
  ({ type, runId: RUN, from: 'AGENT', payload: {}, ...rest }) as unknown as ChunkType;

const start = (messageId: string) => c('start', { payload: { messageId } });
const stepStart = (messageId: string) => c('step-start', { payload: { messageId } });
const stepFinish = () => c('step-finish');
const finish = () => c('finish', { payload: { stepResult: { reason: 'stop' } } });
const abort = () => c('abort');
const text = (id: string, delta: string) => [
  c('text-start', { payload: { id } }),
  c('text-delta', { payload: { id, text: delta } }),
];
const reasoning = (id: string, delta: string) => [
  c('reasoning-start', { payload: { id } }),
  c('reasoning-delta', { payload: { id, text: delta } }),
  c('reasoning-end', { payload: { id } }),
];
const userMessage = (id: string, body: string) =>
  c('data-user-message', { data: { id, type: 'user', contents: body, createdAt: new Date().toISOString() } });
const pending = (id: string, body: string) =>
  c('data-user-message-pending', { data: { id, contents: body, metadata: { status: 'pending' } } });
const signal = (id: string, body: string, extra: Record<string, unknown> = {}) =>
  c('data-signal', {
    data: {
      id,
      type: 'system-reminder',
      tagName: 'system-reminder',
      contents: body,
      createdAt: new Date().toISOString(),
      ...extra,
    },
  });
const status = (data: unknown, runId: string | undefined = RUN) => c('data-om-status', { data, runId });

const run = (chunks: ChunkType[], conversation: MastraDBMessage[] = []): MastraDBMessage[] =>
  chunks.reduce(
    (rows, chunk) =>
      accumulateChunk({
        chunk,
        conversation: rows,
        metadata: { mode: 'stream', ...(chunk.runId ? { runId: chunk.runId } : {}) },
      }),
    conversation,
  );

const shape = (rows: MastraDBMessage[]) => rows.map(row => `${row.role}:${row.id}`);

const partTypes = (row: MastraDBMessage | undefined) => row?.content.parts.map(part => part.type);

const states = (row: MastraDBMessage | undefined) =>
  row?.content.parts
    .filter(part => part.type === 'text' || part.type === 'reasoning')
    .map(part => (part as { state?: string }).state);

describe('live rows match stored rows', () => {
  it.each([
    ['pending', [pending('u2', 'Also this')]],
    ['delivered', [pending('u2', 'Also this'), userMessage('u2', 'Also this')]],
  ])('keeps a failure on its run when a mid-step message is %s (#34053)', (_state, message) => {
    const rows = run([
      start('a1'),
      stepStart('a1'),
      ...text('t1', 'Before. '),
      ...message,
      c('error', { payload: { error: 'timed out' } }),
    ]);
    expect(rows.map(row => row.role)).toEqual(['assistant', 'assistant', 'user']);
    expect(rows[0]!.id).toBe('a1');
    expect(rows[1]!.content.metadata?.status).toBe('error');
    expect(rows[2]!.id).toBe('u2');
  });

  it('adds a failure at the end when its run has no reply yet', () => {
    const rows = run([pending('u2', 'Hello'), c('error', { payload: { error: 'timed out' } })]);
    expect(rows.map(row => row.role)).toEqual(['user', 'assistant']);
  });

  it('keeps the rest of a step on the open reply after a mid-step user message', () => {
    const rows = run([
      start('a1'),
      stepStart('a1'),
      ...text('t1', 'Before. '),
      pending('u2', 'Also this'),
      userMessage('u2', 'Also this'),
      c('text-delta', { payload: { id: 't1', text: 'After.' } }),
      stepFinish(),
      finish(),
    ]);
    expect(shape(rows)).toEqual(['assistant:a1', 'user:u2']);
    expect((rows[0]!.content.parts[0] as { text: string }).text).toBe('Before. After.');
    expect(states(rows[0])).toEqual(['done']);
  });

  it('finishes the reply above a mid-step message once the next step streams', () => {
    const rows = run([
      start('a1'),
      stepStart('a1'),
      ...text('t1', 'Before. '),
      pending('u2', 'Also this'),
      userMessage('u2', 'Also this'),
      c('text-delta', { payload: { id: 't1', text: 'After.' } }),
      c('text-end', { payload: { id: 't1' } }),
      stepFinish(),
      stepStart('a2'),
      ...text('t2', 'Next step.'),
    ]);
    expect(shape(rows)).toEqual(['assistant:a1', 'user:u2', 'assistant:a2']);
    expect(states(rows[0])).toEqual(['done']);
    expect(states(rows[2])).toEqual(['streaming']);
  });

  it('gives a persisted signal its own row with the stored metadata', () => {
    const rows = run([
      start('a1'),
      stepStart('a1'),
      ...text('t1', 'Hi'),
      signal('s1', 'Tasks updated', { providerOptions: { mastra: { x: 1 } }, metadata: { kind: 'tasks' } }),
    ]);
    expect(shape(rows)).toEqual(['assistant:a1', 'signal:s1']);
    const stored = rows[1]!;
    expect(stored.content.metadata?.signal).toMatchObject({
      id: 's1',
      tagName: 'system-reminder',
      metadata: { kind: 'tasks' },
    });
    expect((stored.content as { providerMetadata?: unknown }).providerMetadata).toEqual({ mastra: { x: 1 } });
  });

  it('shows no row for a delivery-only signal', () => {
    const rows = run([start('a1'), stepStart('a1'), ...text('t1', 'Hi'), signal('s1', 'ping', { transient: true })]);
    expect(shape(rows)).toEqual(['assistant:a1']);
  });

  it('keeps reply parts and finish on the reply behind a trailing signal', () => {
    const rows = run([
      start('a1'),
      stepStart('a1'),
      ...text('t1', 'Hi'),
      signal('s1', 'Tasks updated'),
      c('source', { payload: { id: 'src', sourceType: 'url', url: 'https://example.com', title: 'x' } }),
      c('file', { payload: { data: 'aGk=', mimeType: 'text/plain' } }),
      c('redacted-reasoning', { payload: { data: 'zzz' } }),
      status({ step: 1 }),
      finish(),
    ]);
    expect(shape(rows)).toEqual(['assistant:a1', 'signal:s1']);
    expect(partTypes(rows[0])).toEqual(expect.arrayContaining(['text', 'source-url', 'file', 'data-om-status']));
    expect(states(rows[0])!.every(state => state !== 'streaming')).toBe(true);
  });

  it('closes the reply behind a signal when the next step starts', () => {
    const rows = run([
      start('a1'),
      stepStart('a1'),
      ...text('t1', 'First'),
      stepFinish(),
      signal('s1', 'Tasks updated'),
      stepStart('a2'),
      ...text('t2', 'Second'),
      finish(),
    ]);
    expect(shape(rows)).toEqual(['assistant:a1', 'signal:s1', 'assistant:a2']);
    expect(states(rows[0])).toEqual(['done']);
    expect(states(rows[2])).toEqual(['done']);
  });

  it('closes the reply behind a signal on abort', () => {
    const rows = run([start('a1'), stepStart('a1'), ...text('t1', 'First'), signal('s1', 'x'), abort()]);
    expect(states(rows[0])).toEqual(['done']);
  });

  it('lets the step take the row run data opened before a signal', () => {
    const rows = run([
      userMessage('u1', 'Hello'),
      status({ phase: 'loading' }),
      signal('s1', 'Session access'),
      start('a1'),
      stepStart('a1'),
      ...text('t1', 'Hi'),
      finish(),
    ]);
    expect(shape(rows)).toEqual(['user:u1', 'signal:s1', 'assistant:a1']);
    expect(partTypes(rows[2])).toEqual(expect.arrayContaining(['data-om-status', 'text']));
  });

  it('drops reasoning from a step a steer interrupted before content', () => {
    // Core cancels the request and retries under a new id; storage keeps no row for the cut step.
    const rows = run([
      userMessage('u1', 'Owls?'),
      start('a0'),
      stepStart('a0'),
      ...reasoning('r1', 'Thinking...'),
      pending('u2', 'Snowy owls too'),
      userMessage('u2', 'Snowy owls too'),
      stepStart('a1'),
      ...reasoning('r2', 'Plan'),
      ...text('t1', 'Owls are...'),
      stepFinish(),
      finish(),
    ]);
    expect(shape(rows)).toEqual(['user:u1', 'user:u2', 'assistant:a1']);
    expect(partTypes(rows[2])?.filter(type => type !== 'step-start')).toEqual(['reasoning', 'text']);
  });

  it('keeps a reply below the user message it answers when the step reuses the start id', () => {
    const rows = run([
      start('a1'),
      userMessage('u1', 'Tell me about owls'),
      stepStart('a1'),
      ...text('t1', 'Owls are...'),
      stepFinish(),
      finish(),
    ]);
    expect(shape(rows)).toEqual(['user:u1', 'assistant:a1']);
  });

  it('keeps the reply id when the step starts before its user message echoes', () => {
    const rows = run([
      start('a1'),
      stepStart('a1'),
      userMessage('u1', 'Tell me about owls'),
      ...text('t1', 'Owls are...'),
      stepFinish(),
      finish(),
    ]);
    expect(shape(rows)).toEqual(['user:u1', 'assistant:a1']);
  });

  it('keeps the reply id when the step starts before a pending user message reconciles', () => {
    const rows = run([
      pending('u1', 'Tell me about owls'),
      start('a1'),
      stepStart('a1'),
      userMessage('u1', 'Tell me about owls'),
      ...text('t1', 'Owls are...'),
    ]);
    expect(shape(rows)).toEqual(['user:u1', 'assistant:a1']);
  });

  it('keeps a signal echoed before model output above the reply', () => {
    const rows = run([start('a1'), stepStart('a1'), signal('s1', 'Reminder'), ...text('t1', 'Owls are...')]);
    expect(shape(rows)).toEqual(['signal:s1', 'assistant:a1']);
  });

  it('leaves a reply that already streamed in place when a signal arrives', () => {
    const rows = run([start('a1'), stepStart('a1'), ...text('t1', 'Owls are...'), signal('s1', 'Reminder')]);
    expect(shape(rows)).toEqual(['assistant:a1', 'signal:s1']);
  });

  it('routes run chunks without a run id to the open reply', () => {
    const rows = run([
      start('a1'),
      stepStart('a1'),
      ...text('t1', 'Hi'),
      signal('s1', 'x'),
      c('data-spec', { runId: undefined, data: { spec: 1 } }),
    ]);
    expect(shape(rows)).toEqual(['assistant:a1', 'signal:s1']);
    expect(partTypes(rows[0])).toEqual(expect.arrayContaining(['data-spec']));
  });
});

describe('model call retries', () => {
  const contents = (rows: MastraDBMessage[]) =>
    rows.map(row =>
      row.content.parts.flatMap(part =>
        part.type === 'text' ? [part.text] : part.type === 'step-start' ? [] : [part.type],
      ),
    );
  const toolCall = (toolCallId: string) => c('tool-call', { payload: { toolCallId, toolName: 'lookup', args: {} } });

  it('drops the text of a failed attempt when its retry starts', () => {
    const rows = run([
      start('a1'),
      stepStart('a1'),
      ...text('t1', 'Apple\nBanana\nOr'),
      stepStart('a1'),
      ...text('t2', 'Apple\nBanana\nOrange'),
    ]);
    expect(contents(rows)).toEqual([['Apple\nBanana\nOrange']]);
  });

  it('drops the reasoning streamed before the failed text', () => {
    const rows = run([
      start('a1'),
      stepStart('a1'),
      ...reasoning('r1', 'Hmm'),
      ...text('t1', 'App'),
      stepStart('a1'),
      ...reasoning('r2', 'Hmm'),
      ...text('t2', 'Apple'),
    ]);
    expect(contents(rows)).toEqual([['reasoning', 'Apple']]);
  });

  it('keeps finished steps, even when the provider reuses the text id', () => {
    const rows = run([
      start('a1'),
      stepStart('a1'),
      ...text('t1', 'First.'),
      stepFinish(),
      stepStart('a1'),
      ...text('t1', 'Sec'),
      stepStart('a1'),
      ...text('t1', 'Second.'),
    ]);
    expect(contents(rows)).toEqual([['First.', 'Second.']]);
  });

  it('keeps text before a tool call whose step never finished', () => {
    const rows = run([
      start('a1'),
      stepStart('a1'),
      ...text('t1', 'Let me check.'),
      toolCall('call-1'),
      stepStart('a1'),
      ...text('t2', 'Don'),
      stepStart('a1'),
      ...text('t3', 'Done.'),
    ]);
    expect(contents(rows)).toEqual([['Let me check.', 'tool-invocation', 'Done.']]);
  });
});
