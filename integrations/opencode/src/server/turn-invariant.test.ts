import { describe, expect, it } from 'vitest';
import { coverageProblems, coveredByRecord, invalidRequest, unreadUnits } from '../../test/support/coverage.js';
import type { CoverageInput } from '../../test/support/coverage.js';
import { testEngine } from '../../test/support/engine.js';
import type { HookMessage, MastraDBMessage } from './contracts.js';

// The invariant helper the turn driver's tests rely on must report what it claims to: these cases
// hand it requests that lose, hide or duplicate context and check that each is reported, against
// the real engine's verdict.

const { om } = testEngine({});
const T = Date.parse('2026-12-11T09:00:00Z');

/** A stored text unit at `T + offset` ms. */
function row(id: string, offset: number, role: 'user' | 'assistant' = 'user'): MastraDBMessage {
  return {
    id,
    role,
    threadId: 'ses_helper',
    createdAt: new Date(T + offset),
    content: { format: 2, parts: [{ type: 'text', text: `unit ${id}`, createdAt: T + offset }] },
  } as MastraDBMessage;
}

/** A record whose cursor sits at `T + offset` ms, with the given observed ids. */
function record(offset: number, observedMessageIds: string[] = []): NonNullable<CoverageInput['record']> {
  return {
    id: 'rec',
    lastObservedAt: new Date(T + offset),
    observedMessageIds,
    metadata: {},
  } as unknown as NonNullable<CoverageInput['record']>;
}

/** Three units, the first two observed by the cursor. */
const rows = [row('a', 0), row('b', 10, 'assistant'), row('c', 20)];
const observedTwo = record(15);

/** The input for one call over `rows`, with `sent` and the rest overridable. */
function input(sent: string[], overrides: Partial<CoverageInput> = {}): CoverageInput {
  return {
    engine: om,
    rows,
    record: observedTwo,
    sent: new Set(sent),
    view: new Set(rows.map((unit) => unit.id)),
    checkpointSent: false,
    unread: new Set(),
    floor: new Set(),
    ...overrides,
  };
}

describe('coverage problems', () => {
  it('accepts a request that sends what is unobserved and drops what is observed', () => {
    expect(coverageProblems(input(['c']))).toEqual([]);
  });

  it('reports a unit dropped while unobserved', () => {
    expect(coverageProblems(input([]))).toEqual(['unit c is neither sent nor observed']);
  });

  it('reports an unread unit dropped although it is observed', () => {
    expect(coverageProblems(input(['c'], { unread: new Set(['b']) }))).toEqual(['unread unit b is not sent']);
  });

  it('reports a unit sent raw and as observations unless it is unread or kept for the floor', () => {
    expect(coverageProblems(input(['b', 'c']))).toEqual(['unit b is sent raw and as observations']);
    expect(coverageProblems(input(['b', 'c'], { unread: new Set(['b']) }))).toEqual([]);
    expect(coverageProblems(input(['b', 'c'], { floor: new Set(['b']) }))).toEqual([]);
  });

  it('reports a compacted unit whose checkpoint is gone, and accepts it while the checkpoint is sent', () => {
    const view = new Set(['a', 'b']);
    expect(coverageProblems(input([], { view }))).toEqual(['unit c was compacted and its checkpoint is gone']);
    expect(coverageProblems(input([], { view, checkpointSent: true }))).toEqual([]);
  });

  it('decides coverage from the record: ids, cursor time, and end markers', () => {
    expect(coveredByRecord(row('x', 30), record(15, ['x']))).toBe(true);
    expect(coveredByRecord(row('x', 15), record(15))).toBe(true);
    // With observed ids, a unit at the cursor time is told apart by id.
    expect(coveredByRecord(row('x', 15), record(15, ['y']))).toBe(false);
    const marked = row('x', 30, 'assistant');
    marked.content.parts.push({ type: 'data-om-observation-end', data: {} } as never);
    expect(coveredByRecord(marked, record(15))).toBe(true);
    marked.content.parts.push({ type: 'text', text: 'after the marker' } as never);
    expect(coveredByRecord(marked, record(15))).toBe(false);
  });
});

describe('request validity', () => {
  it('reports a tool call separated from its result and a result without its call', () => {
    const call: HookMessage = {
      id: 'a1',
      role: 'assistant',
      content: [{ type: 'tool-call', id: 'call_1', name: 'read', input: {} }],
    } as HookMessage;
    const result: HookMessage = {
      role: 'tool',
      content: [{ type: 'tool-result', id: 'call_1', name: 'read', result: { type: 'text', value: 'x' } }],
    } as HookMessage;
    const user: HookMessage = { id: 'u1', role: 'user', content: [{ type: 'text', text: 'hi' }] } as HookMessage;

    expect(invalidRequest([user, call, result])).toEqual([]);
    expect(invalidRequest([user, call])).toEqual(['tool call call_1 has no result at the end']);
    expect(invalidRequest([user, result])).toEqual(['orphan tool result call_1 at 1']);
    expect(invalidRequest([call, result])).toEqual(['first message is not a user message']);
  });
});

describe('unread units', () => {
  const units = [
    { id: 'u1', role: 'user', origin: 'user', calledTools: false },
    { id: 'a1', role: 'assistant', origin: 'assistant', calledTools: true },
    { id: 'u2', role: 'user', origin: 'user', calledTools: false },
  ] as const;

  it('counts new units and the opener at steps 0 and 1', () => {
    const previous = new Set(['u1', 'a1']);
    expect([...unreadUnits({ units: [...units], previous, previousUnread: new Set(), step: 0, restarted: false })]).toEqual([
      'u2',
    ]);
    expect([...unreadUnits({ units: [...units], previous: new Set(['u1', 'a1', 'u2']), previousUnread: undefined, step: 2, restarted: false })]).toEqual([]);
  });

  it('repeats the unread units of the attempt a retry repeats', () => {
    const previous = new Set(['u1', 'a1', 'u2']);
    expect([...unreadUnits({ units: [...units], previous, previousUnread: new Set(['a1', 'u2']), step: 0, restarted: false })]).toEqual([
      'a1',
      'u2',
    ]);
  });

  it('accepts a final reply that was stored and observed at idle and not sent at the next turn', () => {
    const view = [
      { id: 'a', role: 'user', origin: 'user', calledTools: false },
      { id: 'b', role: 'assistant', origin: 'assistant', calledTools: false },
      { id: 'c', role: 'user', origin: 'user', calledTools: false },
    ] as const;
    // `b` is the final reply idle mirroring stored and an observation covered; `c` opens the turn.
    const unread = unreadUnits({ units: [...view], previous: new Set(['a']), previousUnread: new Set(), step: 0, restarted: false });
    expect(unread).toEqual(new Set(['c']));
    expect(coverageProblems(input(['c'], { unread }))).toEqual([]);
  });

  it('still reports a tool result in that position that was observed and not sent', () => {
    const view = [
      { id: 'a', role: 'user', origin: 'user', calledTools: false },
      { id: 'b', role: 'assistant', origin: 'assistant', calledTools: true },
      { id: 'c', role: 'user', origin: 'user', calledTools: false },
    ] as const;
    const unread = unreadUnits({ units: [...view], previous: new Set(['a']), previousUnread: new Set(), step: 0, restarted: false });
    expect(coverageProblems(input(['c'], { unread }))).toEqual(['unread unit b is not sent']);
  });

  it('reports a reply cut at the output limit that was observed and not sent', () => {
    const view = [
      { id: 'a', role: 'user', origin: 'user', calledTools: false },
      { id: 'b', role: 'assistant', origin: 'assistant', calledTools: false },
      { id: 'c', role: 'user', origin: 'user', calledTools: false },
    ] as const;
    const unread = unreadUnits({
      units: [...view],
      previous: new Set(['a']),
      previousUnread: new Set(),
      step: 0,
      restarted: false,
      cut: new Set(['b']),
    });
    expect(coverageProblems(input(['c'], { unread }))).toEqual(['unread unit b is not sent']);
  });

  it('exempts a completed reply from the duplicate check only in the call that first sees it', () => {
    // `b` is a completed final reply, observed; the hook first saw it in this call.
    expect(coverageProblems(input(['b', 'c'], { firstSeen: new Set(['b', 'c']) }))).toEqual([]);
    // One call later it is no longer new, so sending it raw next to its observation is reported.
    expect(coverageProblems(input(['b', 'c'], { firstSeen: new Set(['c']) }))).toEqual([
      'unit b is sent raw and as observations',
    ]);
  });

  it('refuses a storedOutside id that a hook view held', () => {
    expect(() =>
      unreadUnits({
        units: [...units],
        previous: new Set(['u1', 'a1']),
        previousUnread: new Set(),
        step: 0,
        restarted: false,
        storedOutside: new Set(['a1']),
      }),
    ).toThrow('storedOutside lists a1, which a hook view held');
  });

  it('never counts units stored outside the hook as new', () => {
    const unread = unreadUnits({
      units: [...units],
      previous: new Set(),
      previousUnread: undefined,
      step: 2,
      restarted: false,
      storedOutside: new Set(['u1', 'a1', 'u2']),
    });
    expect(unread).toEqual(new Set());
  });

  it('keeps what a call whose reply did not complete sent unread, whatever new prompt arrives', () => {
    const view = [...units, { id: 'u3', role: 'user', origin: 'user', calledTools: false } as const];
    const unread = unreadUnits({
      units: view,
      previous: new Set(['u1', 'a1', 'u2']),
      previousUnread: new Set(['a1']),
      step: 0,
      restarted: false,
      unanswered: new Set(['a1']),
    });
    expect(unread).toEqual(new Set(['a1', 'u3']));
    // Without it the same view leaves the tool step read.
    expect(unreadUnits({ units: view, previous: new Set(['u1', 'a1', 'u2']), previousUnread: new Set(['a1']), step: 0, restarted: false })).toEqual(
      new Set(['u3']),
    );
  });

  it('after a restart, counts the newest tool step and what follows it', () => {
    const previous = new Set(['u1', 'a1']);
    expect(new Set(unreadUnits({ units: [...units], previous, previousUnread: undefined, step: 0, restarted: true }))).toEqual(
      new Set(['a1', 'u2']),
    );
  });
});
