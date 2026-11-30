import { afterEach, describe, expect, it, vi } from 'vitest';
import type { MastraDBMessage } from '../';
import { persistProcessorDataChunk } from '../../../stream/base/output';
import { CacheKeyGenerator } from '../cache/CacheKeyGenerator';
import { MessageList } from '../index';
import { MessageMerger } from './MessageMerger';

type Part = MastraDBMessage['content']['parts'][number];
const createdAt = new Date('2026-09-14T00:00:00Z');
const step: Part = { type: 'step-start' };
const text = (value: string): Part => ({ type: 'text', text: value });
const tool = (id: string, result = false): Part => ({
  type: 'tool-invocation',
  toolInvocation: result
    ? { state: 'result', toolCallId: id, toolName: 'lookup', args: { id }, result: { value: id } }
    : { state: 'call', toolCallId: id, toolName: 'lookup', args: { id } },
});
const message = (parts: Part[]): MastraDBMessage => ({
  id: 'assistant-1',
  role: 'assistant',
  createdAt,
  content: { format: 2, parts: structuredClone(parts) },
});

function merge(initial: Part[], incoming: Part[]) {
  const list = new MessageList();
  list.add(message(initial), 'response');
  list.add({ ...message(incoming), createdAt: new Date(createdAt.getTime() + 1000) }, 'response');
  return list;
}

function expectParts(list: MessageList, expected: Part[]) {
  const parts = list.get.all.db()[0]!.content.parts;
  expect(parts).toHaveLength(expected.length);
  expect(parts).toMatchObject(expected);
}

/** Merge the initial message, then one incoming message per array, in order. */
function mergeSequence(initial: Part[], ...incomings: Part[][]) {
  const list = new MessageList();
  list.add(message(initial), 'response');
  incomings.forEach((parts, i) => {
    list.add({ ...message(parts), createdAt: new Date(createdAt.getTime() + (i + 1) * 1000) }, 'response');
  });
  return list;
}

describe('MessageMerger insertion positions', () => {
  it('keeps a tool anchor after inserted text and before its following text', () => {
    expectParts(merge([step, tool('c1'), tool('c2')], [tool('c1', true), text('mid'), tool('c2', true), text('end')]), [
      step,
      tool('c1', true),
      step,
      text('mid'),
      tool('c2', true),
      step,
      text('end'),
    ]);
  });

  it('preserves reasoning without injecting step-starts', () => {
    const reasoning: Part[] = [
      { type: 'reasoning', reasoning: 'First thought', details: [{ type: 'text', text: 'First thought' }] },
      { type: 'reasoning', reasoning: 'Second thought', details: [{ type: 'text', text: 'Second thought' }] },
    ];
    expectParts(merge([step, tool('c1')], [tool('c1', true), ...reasoning]), [step, tool('c1', true), ...reasoning]);
  });

  it('inserts a step-start when a new step opens with a tool call', () => {
    expectParts(merge([step, tool('c1', true)], [tool('c2')]), [step, tool('c1', true), step, tool('c2')]);
  });

  it('keeps parallel tool calls of one step together', () => {
    expectParts(merge([step, tool('c1', true)], [tool('c2'), tool('c3')]), [
      step,
      tool('c1', true),
      step,
      tool('c2'),
      tool('c3'),
    ]);
  });

  it('does not duplicate an explicit step-start before an opening tool call', () => {
    expectParts(merge([step, tool('c1', true)], [step, tool('c2')]), [step, tool('c1', true), step, tool('c2')]);
  });

  it('does not start a new step for the result of an existing call', () => {
    expectParts(merge([step, tool('c1')], [tool('c1', true)]), [step, tool('c1', true)]);
  });

  it('preserves explicit incoming step-starts', () => {
    expectParts(merge([tool('c1')], [tool('c1', true), step, text('A'), text('B')]), [
      tool('c1', true),
      step,
      text('A'),
      text('B'),
    ]);
  });

  it('appends parts in order when there are no tool anchors', () => {
    expectParts(merge([tool('c1', true)], [text('A'), text('B')]), [tool('c1', true), step, text('A'), text('B')]);
  });

  it('resets synthetic insertion drift when crossing the first anchor', () => {
    expectParts(merge([tool('c1')], [text('before'), tool('c1', true), text('A'), text('B')]), [
      step,
      text('before'),
      tool('c1', true),
      step,
      text('A'),
      text('B'),
    ]);
  });

  it('preserves distinct data parts with the same payload and deduplicates repeated IDs', () => {
    const question = (id: string): Part => ({ type: 'data-question', id, data: { prompt: 'Continue?' } });
    const list = merge([tool('c1'), question('q1')], [tool('c1', true), question('q2')]);
    expectParts(list, [tool('c1', true), question('q2'), question('q1')]);

    list.add(message([tool('c1', true), question('q1'), question('q2')]), 'response');
    expectParts(list, [tool('c1', true), question('q2'), question('q1')]);
  });

  it('deduplicates a stored data part without an ID against an incoming copy with one', () => {
    const stored: Part = { type: 'data-question', data: { prompt: 'Continue?' } };
    const withId: Part = { ...stored, id: 'q1' };

    expectParts(merge([tool('c1', true), stored], [tool('c1', true), withId]), [tool('c1', true), stored]);
    expectParts(merge([tool('c1', true), withId], [tool('c1', true), stored]), [tool('c1', true), withId]);
  });

  it('matches a stored data part without an ID to at most one incoming ID with the same payload', () => {
    const stored: Part = { type: 'data-question', data: { prompt: 'Continue?' } };
    const q1: Part = { ...stored, id: 'q1' };
    const q2: Part = { ...stored, id: 'q2' };

    // q1 matches its stored copy by ID, so only q2 is left to match the id-less part.
    expectParts(merge([tool('c1', true), stored, q1], [tool('c1', true), q1, q2]), [tool('c1', true), stored, q1]);
    expectParts(merge([tool('c1', true), stored], [tool('c1', true), q1, q2]), [tool('c1', true), q1, stored]);
    expectParts(merge([stored, tool('c1', true)], [tool('c1', true), q1, q2]), [stored, tool('c1', true), q1]);
  });

  it('treats an empty-string data part ID as an ID', () => {
    const empty: Part = { type: 'data-question', id: '', data: { prompt: 'Continue?' } };
    const q1: Part = { ...empty, id: 'q1' };

    expectParts(merge([tool('c1', true), empty], [tool('c1', true), q1]), [tool('c1', true), q1, empty]);
  });

  it('only counts IDs from data parts with the same type and payload', () => {
    const stored: Part = { type: 'data-question', data: { prompt: 'Continue?' } };
    const status: Part = { type: 'data-status', id: 'q1', data: { state: 'waiting' } };
    const q1: Part = { ...stored, id: 'q1' };

    expectParts(merge([tool('c1', true), stored, status], [tool('c1', true), q1, status]), [
      tool('c1', true),
      stored,
      status,
    ]);
  });

  it('keeps an empty-string ID when persisting a processor data chunk', () => {
    const list = new MessageList();
    persistProcessorDataChunk(list, 'assistant-1', { type: 'data-question', id: '', data: { prompt: 'Continue?' } });

    const [part] = list.get.all.db()[0]!.content.parts;
    expect(part).toMatchObject({ type: 'data-question', data: { prompt: 'Continue?' } });
    expect(part).toHaveProperty('id', '');
  });

  it('does not duplicate parts on repeated updates', () => {
    const incoming = [tool('c1', true), text('A'), text('B')];
    const list = merge([step, tool('c1')], incoming);
    const original = structuredClone(list.get.all.db());
    list.add(message(incoming), 'response');
    expect(list.get.all.db()).toEqual(original);
  });

  it('does not shift a right anchor when an existing text part is suppressed', () => {
    expectParts(
      merge(
        [tool('c1'), text('existing'), tool('c2')],
        [tool('c1', true), text('existing'), tool('c2', true), text('A'), text('B')],
      ),
      [tool('c1', true), text('existing'), tool('c2', true), step, text('A'), text('B')],
    );
  });

  it('does not move anchors when insertion is suppressed by the global part count', () => {
    expectParts(
      merge(
        [text('existing'), tool('c1'), tool('c2')],
        [tool('c1', true), text('existing'), tool('c2', true), text('A'), text('B')],
      ),
      [text('existing'), tool('c1', true), tool('c2', true), step, text('A'), text('B')],
    );
  });

  it('preserves ordering and metadata through stored history and model conversion', () => {
    const modelStep: Part = { type: 'step-start', model: 'openai/gpt-4o', createdAt: 1234567890 };
    const result = { ...tool('c1', true), providerMetadata: { test: { source: 'result' } } };
    const list = merge(
      [modelStep, tool('c1'), tool('c2')],
      [result, text('mid'), tool('c2', true), text('end-A'), text('end-B')],
    );
    const stored = list.get.all.db()[0]!;
    expect(stored.createdAt).toEqual(createdAt);
    expect(stored.content.parts[0]).toMatchObject(modelStep);
    expect(stored.content.parts[1]).toMatchObject(result);
    expect(stored.content.toolInvocations).toHaveLength(2);
    for (const part of stored.content.parts.filter(p => p.type === 'step-start')) {
      expect(part).toMatchObject({ model: 'openai/gpt-4o', createdAt: expect.any(Number) });
    }

    const serialized: MastraDBMessage = JSON.parse(JSON.stringify(stored));
    const restored = new MessageList();
    restored.add({ ...serialized, createdAt: new Date(serialized.createdAt) }, 'memory');
    expect(restored.get.all.db()).toEqual(list.get.all.db());
    const modelParts = restored.get.all.aiV5.model().flatMap(msg => {
      if (typeof msg.content === 'string') return [msg.content];
      return msg.content.map(part => {
        if (part.type === 'text') return part.text;
        if (part.type === 'tool-call' || part.type === 'tool-result') return `${part.type}:${part.toolCallId}`;
        return part.type;
      });
    });
    expect(modelParts).toEqual([
      'tool-call:c1',
      'tool-result:c1',
      'mid',
      'tool-call:c2',
      'tool-result:c2',
      'end-A',
      'end-B',
    ]);
  });

  it.each([2, 3, 4, 5, 6])('preserves %i text parts after a tool result', count => {
    const texts = Array.from({ length: count }, (_, i) => text(`text-${i}`));
    const list = merge([step, tool('c1')], [tool('c1', true), ...texts]);
    expectParts(list, [step, tool('c1', true), step, ...texts]);
  });

  it.each([2, 3])('keeps text and results ordered across %i tool anchors', count => {
    const calls = Array.from({ length: count }, (_, i) => tool(`c${i}`));
    const incoming = calls.flatMap((_, i) => [tool(`c${i}`, true), text(`${i}-A`), text(`${i}-B`)]);
    // Preserve the existing marker policy while inserting before a trailing tool.
    const expected = calls.flatMap((_, i) => [
      tool(`c${i}`, true),
      step,
      text(`${i}-A`),
      ...(i < count - 1 ? [step] : []),
      text(`${i}-B`),
    ]);
    expectParts(merge([step, ...calls], incoming), [step, ...expected]);
  });
});

describe('MessageMerger tool call id reuse across steps', () => {
  const call = (id: string, q: string): Part => ({
    type: 'tool-invocation',
    toolInvocation: { state: 'call', toolCallId: id, toolName: 'lookup', args: { q } },
  });
  const answer = (id: string, q: string): Part => ({
    type: 'tool-invocation',
    toolInvocation: {
      state: 'result',
      toolCallId: id,
      toolName: 'lookup',
      args: { q },
      result: { answer: `result-${q}` },
    },
  });
  const modelParts = (list: MessageList) =>
    list.get.all.aiV5.model().flatMap(msg => {
      if (typeof msg.content === 'string') return [msg.content];
      return msg.content.map(part => {
        if (part.type === 'text') return part.text;
        if (part.type === 'tool-call' || part.type === 'tool-result') return `${part.type}:${part.toolCallId}`;
        return part.type;
      });
    });

  // A gateway that numbers tool calls per response reuses call_0 for every
  // single-call step. Both invocations and their own results must survive.
  it('keeps a later-step call that reuses a completed toolCallId and pairs each result', () => {
    const list = mergeSequence(
      [step, call('call_0', 'a')],
      [answer('call_0', 'a')],
      [call('call_0', 'b')],
      [answer('call_0', 'b')],
    );
    expectParts(list, [step, answer('call_0', 'a'), step, answer('call_0', 'b')]);
  });

  // Arguments must not decide what counts as a new occurrence.
  it('treats a reused toolCallId with identical arguments in a later step as a new call', () => {
    const list = mergeSequence(
      [step, call('call_0', 'a')],
      [answer('call_0', 'a')],
      [call('call_0', 'a')],
      [answer('call_0', 'a')],
    );
    expectParts(list, [step, answer('call_0', 'a'), step, answer('call_0', 'a')]);
  });

  // A gateway can also return a call and its result together in one response. The second
  // invocation must survive even though its parts arrive as a single group.
  it('keeps a later call and its result that arrive together in one response when the id is reused', () => {
    const list = mergeSequence(
      [step, call('call_0', 'a')],
      [answer('call_0', 'a')],
      [call('call_0', 'b'), answer('call_0', 'b')],
    );
    expectParts(list, [step, answer('call_0', 'a'), step, answer('call_0', 'b')]);
  });

  it('keeps a later call and result that arrive together when the arguments repeat a completed id', () => {
    const list = mergeSequence(
      [step, call('call_0', 'a')],
      [answer('call_0', 'a')],
      [call('call_0', 'a'), answer('call_0', 'a')],
    );
    expectParts(list, [step, answer('call_0', 'a'), step, answer('call_0', 'a')]);
  });

  it('sends both pairs to the model when a later response carries the reused call and result together', () => {
    const list = mergeSequence(
      [step, call('call_0', 'a')],
      [answer('call_0', 'a')],
      [step, call('call_0', 'b'), answer('call_0', 'b')],
    );
    expect(modelParts(list)).toEqual([
      'tool-call:call_0',
      'tool-result:call_0',
      'tool-call:call_0',
      'tool-result:call_0',
    ]);
  });

  // The runtime re-adds an already-merged response on the message it belongs to, so re-merging the
  // accumulated parts must not insert a third copy of either occurrence.
  it('adds nothing when the accumulated response is merged again', () => {
    const list = mergeSequence(
      [step, call('call_0', 'a')],
      [answer('call_0', 'a')],
      [call('call_0', 'b')],
      [answer('call_0', 'b')],
      [text('done')],
    );
    const before = structuredClone(list.get.all.db());
    const stored = structuredClone(before[0]!.content.parts) as Part[];
    list.add({ ...message(stored), createdAt }, 'response');
    expect(list.get.all.db()).toEqual(before);
  });

  it('sends both reused-call pairs to the model', () => {
    const list = mergeSequence(
      [step, call('call_0', 'a')],
      [answer('call_0', 'a')],
      [call('call_0', 'b')],
      [answer('call_0', 'b')],
    );
    expect(modelParts(list)).toEqual([
      'tool-call:call_0',
      'tool-result:call_0',
      'tool-call:call_0',
      'tool-result:call_0',
    ]);
  });

  // Each later step that reuses the id opens its own occurrence, not just the second one.
  it('keeps a third step that reuses the same id as its own invocation', () => {
    const list = mergeSequence(
      [step, call('call_0', 'a')],
      [answer('call_0', 'a')],
      [call('call_0', 'b')],
      [answer('call_0', 'b')],
      [call('call_0', 'c')],
      [answer('call_0', 'c')],
    );
    expectParts(list, [step, answer('call_0', 'a'), step, answer('call_0', 'b'), step, answer('call_0', 'c')]);
  });

  // A call that is still streaming when the id is reused is a new invocation too.
  it('opens a new occurrence for a reused id whose call is still streaming', () => {
    const partial: Part = {
      type: 'tool-invocation',
      toolInvocation: { state: 'partial-call', toolCallId: 'call_0', toolName: 'lookup', args: { q: 'b' } },
    };
    const list = mergeSequence([step, call('call_0', 'a')], [answer('call_0', 'a')], [partial]);
    expectParts(list, [step, answer('call_0', 'a'), step, partial]);
  });

  // A provider can report a completed call and its result together in a newer response, under an id
  // an earlier response already finished with the same arguments. Matching by id and arguments alone
  // folds the newer outcome onto the finished occurrence and loses it; a provider-executed combined
  // result is its own occurrence, so both outcomes survive.
  it('keeps a newer combined provider result beside the earlier finished occurrence', () => {
    const providerResult = (q: string, output: string): Part => ({
      type: 'tool-invocation',
      providerExecuted: true,
      toolInvocation: {
        state: 'result',
        toolCallId: 'call_0',
        toolName: 'lookup',
        args: { q },
        result: { answer: output },
      },
    });
    const list = mergeSequence([step, answer('call_0', 'same')], [step, providerResult('same', 'new')]);
    expectParts(list, [step, answer('call_0', 'same'), step, providerResult('same', 'new')]);
  });

  // Folding already-stored history runs the live copy's parts over the stored row after
  // `withoutStaleToolStates` dressed every stale tool part as a pending call. Those parts are
  // anchors only: they must never add an invocation.
  it('anchors an echoed pending call instead of adding an invocation when folding stored history', () => {
    const list = mergeSequence([step, call('call_0', 'a')], [answer('call_0', 'a')]);
    const stored = list.get.all.db()[0]!;
    MessageMerger.merge(
      stored,
      { ...message([call('call_0', 'a'), text('echoed')]), createdAt: new Date(createdAt.getTime() + 3000) },
      { openNewOccurrences: false },
    );
    expectParts(list, [step, answer('call_0', 'a'), step, text('echoed')]);
  });

  // Control: a result for a call already in the list still updates it in place.
  it('still updates an existing call in place when its result arrives', () => {
    expectParts(mergeSequence([step, call('c1', 'a')], [answer('c1', 'a')]), [step, answer('c1', 'a')]);
  });

  // Control: a result without a matching call is appended rather than dropped.
  it('appends a result whose call is not in the list', () => {
    expectParts(mergeSequence([step], [answer('c1', 'a')]), [step, answer('c1', 'a')]);
  });

  // Control: distinct ids in the second step stay separate invocations.
  it('keeps distinct second-step ids as separate invocations', () => {
    const list = mergeSequence(
      [step, call('call_0', 'a')],
      [answer('call_0', 'a')],
      [call('call_1', 'b')],
      [answer('call_1', 'b')],
    );
    expectParts(list, [step, answer('call_0', 'a'), step, answer('call_1', 'b')]);
  });
});

describe('MessageMerger tool updatedAt', () => {
  it('stamps updatedAt on the tool part when its state changes, keeping createdAt', () => {
    const list = merge([step, { ...tool('c1'), createdAt: 1 } as Part], [tool('c1', true)]);
    const part = list.get.all.db()[0]!.content.parts[1] as Part & { createdAt?: number; updatedAt?: number };
    expect(part.createdAt).toBe(1);
    expect(part.updatedAt).toBeGreaterThan(1);
  });

  it('keeps an incoming updatedAt instead of restamping', () => {
    const list = merge([step, tool('c1')], [{ ...tool('c1', true), updatedAt: 42 } as Part]);
    expect((list.get.all.db()[0]!.content.parts[1] as { updatedAt?: number }).updatedAt).toBe(42);
  });

  it('keeps the stamp when a merge repeats the same tool state', () => {
    const list = merge([step, { ...tool('c1', true), updatedAt: 7 } as Part], [tool('c1', true)]);
    expect((list.get.all.db()[0]!.content.parts[1] as { updatedAt?: number }).updatedAt).toBe(7);
  });
});

describe('MessageMerger part-count scaling', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  const reasoning = (count: number): Part[] =>
    Array.from({ length: count }, (_, i) => ({
      type: 'reasoning',
      reasoning: '',
      details: [],
      providerMetadata: { openai: { itemId: `rs_${i}`, reasoningEncryptedContent: `enc_${i}` } },
    }));

  // Counts part-key builds made by the second add (the merge), which used to grow with n².
  function keyBuildsForMerge(initial: Part[], incoming: Part[]) {
    const list = new MessageList();
    list.add(message(initial), 'response');
    const spy = vi.spyOn(CacheKeyGenerator, 'fromDBParts');
    list.add({ ...message(incoming), createdAt: new Date(createdAt.getTime() + 1000) }, 'response');
    const calls = spy.mock.calls.length;
    spy.mockRestore();
    return { calls, parts: list.get.all.db()[0]!.content.parts };
  }

  it('keys each part a bounded number of times when appending many reasoning parts', () => {
    const small = keyBuildsForMerge([step], [step, ...reasoning(500)]);
    const large = keyBuildsForMerge([step], [step, ...reasoning(1000)]);

    expect(small.parts).toHaveLength(501);
    expect(large.parts).toHaveLength(1001);
    expect(large.parts.slice(1)).toMatchObject(reasoning(1000));
    // Linear: about one key per part. Quadratic merging made ~1.5 * n² calls (1.5M for n = 1000).
    expect(large.calls).toBeLessThanOrEqual(2 * 1002);
    expect(large.calls / small.calls).toBeLessThan(2.5);
  });

  it('keys each part a bounded number of times when inserting between tool anchors', () => {
    const many = reasoning(1000);
    const { calls, parts } = keyBuildsForMerge([step, tool('c1')], [step, ...many, tool('c1', true), text('done')]);

    expect(parts).toHaveLength(1004);
    expect(parts[0]).toMatchObject(step);
    expect(parts.slice(1, 1001)).toMatchObject(many);
    expect(parts.slice(1001)).toMatchObject([tool('c1', true), step, text('done')]);
    expect(calls).toBeLessThanOrEqual(2 * 1005);
  });

  it('scans existing parts between tool anchors a bounded number of times', () => {
    const existing = reasoning(400);
    const added = reasoning(800).slice(400);
    const latest = message([step, tool('c1'), ...existing]);
    const incoming = message([step, tool('c1', true), ...added, ...existing]);

    // Counts the existing parts read through slices of the merged message's parts. Rescanning the
    // anchored interval for every inserted part read ~1.5 * n² of them (240k for n = 400).
    let scanned = 0;
    const slice = Array.prototype.slice;
    vi.spyOn(Array.prototype, 'slice').mockImplementation(function (this: unknown[], ...args) {
      const result = slice.apply(this, args);
      if (this === latest.content.parts) scanned += result.length;
      return result;
    });
    MessageMerger.merge(latest, incoming);
    vi.restoreAllMocks();

    const parts = latest.content.parts;
    expect(parts).toHaveLength(802);
    expect(parts.slice(0, 2)).toMatchObject([step, tool('c1', true)]);
    expect(parts.slice(2, 402)).toMatchObject(added);
    expect(parts.slice(402)).toMatchObject(existing);
    expect(scanned).toBeLessThanOrEqual(2 * 802);
  });
});
