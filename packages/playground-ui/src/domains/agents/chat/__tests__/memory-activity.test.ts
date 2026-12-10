import type { MastraDBMessage, MastraMessagePart } from '@mastra/core/agent/message-list';
import { describe, expect, it } from 'vitest';
import { withoutMemoryActivity } from '../memory-activity';

type OmMarkerData = {
  cycleId: string;
  operationType: 'observation' | 'reflection';
  tokensToObserve?: number;
  tokensObserved?: number;
  tokensToBuffer?: number;
  tokensBuffered?: number;
};
const om = (name: string, data: OmMarkerData): MastraMessagePart => ({ type: `data-om-${name}`, data });

const sqlCall: MastraMessagePart = {
  type: 'tool-invocation',
  toolInvocation: {
    state: 'result',
    toolCallId: 'call-sql',
    toolName: 'warehouse_execute_sql',
    args: { query: 'select 1' },
    result: { rows: [] },
  },
};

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

const stateSignal = (id: string, stateId: string, mode: 'snapshot' | 'delta' = 'snapshot') =>
  message(id, 'signal', [{ type: 'text', text: `${stateId} text` }], {
    signal: { id, type: 'state', tagName: stateId, metadata: { state: { id: stateId, mode } } },
  });

const buffering = [
  om('buffering-start', { cycleId: 'c1', operationType: 'observation', tokensToBuffer: 12100 }),
  om('buffering-end', { cycleId: 'c1', operationType: 'observation', tokensBuffered: 12100 }),
];

describe('withoutMemoryActivity', () => {
  it('drops memory markers from a step and keeps the tool call beside them', () => {
    const step = message('a1', 'assistant', [
      { type: 'step-start' },
      ...buffering,
      sqlCall,
      { type: 'text', text: '42' },
    ]);

    const [shown] = withoutMemoryActivity([step]);

    expect(shown?.content.parts).toEqual([{ type: 'step-start' }, sqlCall, { type: 'text', text: '42' }]);
  });

  it('drops a message that carried only memory markers, so no empty row is drawn', () => {
    const user = message('u1', 'user', [{ type: 'text', text: 'How many?' }]);
    const memoryOnly = message('a1', 'assistant', [{ type: 'step-start' }, ...buffering]);
    const reply = message('a2', 'assistant', [sqlCall]);

    expect(withoutMemoryActivity([user, memoryOnly, reply])).toEqual([user, reply]);
  });

  it('drops the current-time signal, snapshot and update, and keeps other state signals', () => {
    const scopes = stateSignal('s1', 'knowledge-scopes');
    const shown = withoutMemoryActivity([
      scopes,
      stateSignal('s2', 'current-time'),
      stateSignal('s3', 'current-time', 'delta'),
    ]);

    expect(shown).toEqual([scopes]);
  });

  it('keeps a message that merely mentions memory or the time in its text', () => {
    const text = message('a1', 'assistant', [{ type: 'text', text: 'current-time: Buffering observations' }]);

    expect(withoutMemoryActivity([text])).toEqual([text]);
  });

  it('leaves the messages it was given, and the ones it keeps whole, untouched', () => {
    const untouched = message('u1', 'user', [{ type: 'text', text: 'Hi' }]);
    const step = message('a1', 'assistant', [...buffering, sqlCall]);
    const before = structuredClone([untouched, step]);

    const shown = withoutMemoryActivity([untouched, step]);

    expect([untouched, step]).toEqual(before);
    expect(shown[0]).toBe(untouched);
  });

  it('hands a settled row back as the same object while a later reply streams in', () => {
    const settled = message('a1', 'assistant', [...buffering, sqlCall]);
    const streaming = message('a2', 'assistant', [
      om('buffering-start', { cycleId: 'c2', operationType: 'observation' }),
    ]);
    const first = withoutMemoryActivity([settled, streaming]);
    const grown = message('a2', 'assistant', [
      om('buffering-start', { cycleId: 'c2', operationType: 'observation' }),
      { type: 'text', text: 'Hi' },
    ]);

    const next = withoutMemoryActivity([settled, grown]);

    expect(first).toHaveLength(1);
    expect(next[0]).toBe(first[0]);
    expect(next[1]?.content.parts).toEqual([{ type: 'text', text: 'Hi' }]);
  });
});
