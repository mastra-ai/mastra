import type { MastraDBMessage } from '@mastra/core/agent';
import type { SessionRequestMessage } from '@opencode/plugin/promise/session';
import { describe, expect, it } from 'vitest';
import { coverageProblems, invalidRequest, unreadUnits } from '../../__tests__/test-utils/coverage.js';
import type { CoverageInput } from '../../__tests__/test-utils/coverage.js';
import { testEngine } from '../../__tests__/test-utils/engine.js';

// Per rule, one request that loses, hides or duplicates context, which the invariant helper must report.

const { om } = testEngine({});
const T = Date.parse('2026-12-11T09:00:00Z');

function row(id: string, offset: number, role: 'user' | 'assistant' = 'user'): MastraDBMessage {
  return {
    id,
    role,
    threadId: 'ses_helper',
    createdAt: new Date(T + offset),
    content: { format: 2, parts: [{ type: 'text', text: `unit ${id}`, createdAt: T + offset }] },
  } as MastraDBMessage;
}

/** Three units, the first two observed by the cursor. */
const rows = [row('a', 0), row('b', 10, 'assistant'), row('c', 20)];
const record = {
  id: 'rec',
  lastObservedAt: new Date(T + 15),
  observedMessageIds: [],
  metadata: {},
} as unknown as CoverageInput['record'];

function input(sent: string[], overrides: Partial<CoverageInput> = {}): CoverageInput {
  return {
    engine: om,
    rows,
    record,
    sent: new Set(sent),
    view: new Set(rows.map(unit => unit.id)),
    checkpointSent: false,
    unread: new Set(),
    floor: new Set(),
    ...overrides,
  };
}

describe('coverage problems', () => {
  it.each([
    ['a unit dropped while unobserved', [], {}, ['unit c is neither sent nor observed']],
    ['a unit sent raw and as observations', ['b', 'c'], {}, ['unit b is sent raw and as observations']],
    ['nothing for an unread unit sent raw', ['b', 'c'], { unread: new Set(['b']) }, []],
    ['nothing for a floor unit sent raw', ['b', 'c'], { floor: new Set(['b']) }, []],
    [
      'a unit with no stored copy that is not sent',
      ['c'],
      { view: new Set(['a', 'b', 'c', 'x']) },
      ['unit x has no stored copy and is not sent'],
    ],
    ['nothing for a unit sent raw in the call that first sees it', ['b', 'c'], { firstSeen: new Set(['b', 'c']) }, []],
    [
      'a compacted unit whose checkpoint is gone',
      [],
      { view: new Set(['a', 'b']) },
      ['unit c was compacted and its checkpoint is gone'],
    ],
    [
      'nothing for a compacted unit while its checkpoint is sent',
      [],
      { view: new Set(['a', 'b']), checkpointSent: true },
      [],
    ],
  ] as Array<[string, string[], Partial<CoverageInput>, string[]]>)('reports %s', (_, sent, overrides, expected) => {
    expect(coverageProblems(input(sent, overrides))).toEqual(expected);
  });

  // `b` was observed; as a tool step or a cut reply the model has not read it, so it must be sent.
  it.each([
    ['a tool result', true, []],
    ['a reply cut at the output limit', false, ['b']],
  ])('reports %s the model has not read that was observed and not sent', (_, calledTools, cut) => {
    const view = [
      { id: 'a', role: 'user', origin: 'user', calledTools: false },
      { id: 'b', role: 'assistant', origin: 'assistant', calledTools },
      { id: 'c', role: 'user', origin: 'user', calledTools: false },
    ] as const;
    const unread = unreadUnits({
      units: [...view],
      previous: new Set(['a']),
      previousUnread: new Set(),
      step: 0,
      restarted: false,
      cut: new Set(cut),
    });
    expect(coverageProblems(input(['c'], { unread }))).toEqual(['unread unit b is not sent']);
  });
});

describe('request validity', () => {
  it('reports a tool call separated from its result and a result without its call', () => {
    const call = {
      id: 'a1',
      role: 'assistant',
      content: [{ type: 'tool-call', id: 'call_1', name: 'read', input: {} }],
    } as SessionRequestMessage;
    const result = {
      role: 'tool',
      content: [{ type: 'tool-result', id: 'call_1', name: 'read', result: { type: 'text', value: 'x' } }],
    } as SessionRequestMessage;
    const user = { id: 'u1', role: 'user', content: [{ type: 'text', text: 'hi' }] } as SessionRequestMessage;

    expect(invalidRequest([user, call, result])).toEqual([]);
    expect(invalidRequest([user, call])).toEqual(['tool call call_1 has no result at the end']);
    expect(invalidRequest([user, result])).toEqual(['orphan tool result call_1 at 1']);
    expect(invalidRequest([call, result])).toEqual(['first message is not a user message']);
  });
});
