import { MockLanguageModelV2 } from '@internal/ai-sdk-v5/test';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod/v4';

import { Agent } from '../agent';
import { mastraDBMessageToSignal } from '../agent/signals';
import { Mastra } from '../mastra';
import { MockMemory } from '../memory/mock';
import type { ComputeStateSignalArgs, ComputeStateSignalResult } from '../processors';
import { InMemoryStore } from '../storage/mock';
import { createTool } from '../tools';

import { TimeSignalProvider } from './index';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

type TimeLane = { stateId: string; computeStateSignal(args: ComputeStateSignalArgs): ComputeStateSignalResult };

function processorOf(provider: TimeSignalProvider): TimeLane {
  return provider.getInputProcessors()[0] as unknown as TimeLane;
}

type Emitted = { metadata: { state: { mode: 'snapshot' | 'delta'; cacheKey: string }; value: unknown } };

/** Minimal hook args: only the fields the time lane reads, shaped like the runner's. */
function args(
  history: Emitted[],
  overrides: { hasSnapshot: boolean; cacheKey?: string; updatedAt?: string },
): ComputeStateSignalArgs {
  const snapshotAt = history.findLastIndex(signal => signal.metadata.state.mode === 'snapshot');
  return {
    threadId: 'thread-1',
    resourceId: 'resource-1',
    contextWindow: { hasSnapshot: overrides.hasSnapshot },
    tracking:
      overrides.cacheKey || overrides.updatedAt
        ? { currentCacheKey: overrides.cacheKey, updatedAt: overrides.updatedAt }
        : undefined,
    activeStateSignals: overrides.hasSnapshot ? history : [],
    lastSnapshot: snapshotAt >= 0 ? history[snapshotAt] : undefined,
    deltasSinceSnapshot: overrides.hasSnapshot && snapshotAt >= 0 ? history.slice(snapshotAt + 1) : [],
  } as unknown as ComputeStateSignalArgs;
}

/** Run the hook the way the runner does: feed what it emitted back as history and tracking. */
function lane(provider: TimeSignalProvider, processor = processorOf(provider)) {
  const history: Emitted[] = [];
  let cacheKey: string | undefined;
  let updatedAt: string | undefined;
  const record = (result: ComputeStateSignalResult) => {
    if (result) {
      history.push({
        metadata: { state: { mode: result.mode ?? 'snapshot', cacheKey: result.cacheKey }, value: result.value },
      });
      cacheKey = result.cacheKey;
      updatedAt = new Date().toISOString();
    }
    return result;
  };
  return {
    async step(other?: TimeSignalProvider) {
      const current = other ? processorOf(other) : processor;
      return record(
        await current.computeStateSignal(args(history, { hasSnapshot: history.length > 0, cacheKey, updatedAt })),
      );
    },
    async dropWindow() {
      // The lane's rows left the context window; tracking and the stored snapshot remain.
      return record(await processor.computeStateSignal(args(history, { hasSnapshot: false, cacheKey, updatedAt })));
    },
  };
}

describe('TimeSignalProvider', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('has a stable id and one stable time-lane processor', () => {
    const provider = new TimeSignalProvider({ timeZone: 'UTC' });
    expect(provider.id).toBe('time-signals');
    const processors = provider.getInputProcessors();
    expect(processors).toHaveLength(1);
    expect(provider.getInputProcessors()[0]).toBe(processors[0]);
    // Tracking is read under stateId; it must equal the emitted lane id.
    expect(processorOf(provider).stateId).toBe('current-time');
  });

  it('defaults to a 15-minute interval aligned to the quarter hour', async () => {
    vi.setSystemTime(new Date('2026-11-24T08:14:59Z'));
    const time = lane(new TimeSignalProvider({ timeZone: 'UTC' }));
    expect(await time.step()).toMatchObject({
      cacheKey: 'time:UTC=2026-11-24T08:00+00:00',
      value: { interval: 15 * MINUTE },
    });
    vi.setSystemTime(new Date('2026-11-24T08:15:00Z'));
    expect(await time.step()).toMatchObject({
      id: 'current-time',
      tagName: 'current-time-update',
      mode: 'delta',
      cacheKey: 'time:UTC=2026-11-24T08:15+00:00',
      contents: 'UTC: 8:15 AM UTC',
      attributes: { changed: 'time' },
      value: { iso: '2026-11-24T08:15:00.000Z', timeZones: ['UTC'], interval: 15 * MINUTE },
      delta: { changed: 'time' },
    });
    vi.setSystemTime(new Date('2026-11-24T08:29:59Z'));
    expect(await time.step()).toBeUndefined();
  });

  it('emits a current-time snapshot on the first step', async () => {
    vi.setSystemTime(new Date('2026-11-24T08:15:30Z'));
    const result = await lane(new TimeSignalProvider({ interval: 'minute', timeZone: 'America/Los_Angeles' })).step();
    expect(result).toMatchObject({
      id: 'current-time',
      tagName: 'current-time',
      mode: 'snapshot',
      cacheKey: 'time:America/Los_Angeles=2026-11-24T00:15-08:00',
      contents: 'America/Los_Angeles: Tuesday, November 24, 2026 at 12:15 AM PST',
      value: { iso: '2026-11-24T08:15:30.000Z', timeZones: ['America/Los_Angeles'], interval: MINUTE },
    });
    expect(result?.attributes).toBeUndefined();
  });

  it('emits nothing within the same minute and a time delta after the boundary', async () => {
    vi.setSystemTime(new Date('2026-11-24T08:15:05Z'));
    const time = lane(new TimeSignalProvider({ interval: 'minute', timeZone: 'UTC' }));
    expect(await time.step()).toBeDefined();
    vi.setSystemTime(new Date('2026-11-24T08:15:59Z'));
    expect(await time.step()).toBeUndefined();
    vi.setSystemTime(new Date('2026-11-24T08:16:00Z'));
    expect((await time.step())?.contents).toBe('UTC: 8:16 AM UTC');
  });

  it('emits a fresh full snapshot when the snapshot has left the context window', async () => {
    vi.setSystemTime(new Date('2026-11-24T08:15:05Z'));
    const time = lane(new TimeSignalProvider({ interval: 'minute', timeZone: 'UTC' }));
    await time.step();
    vi.setSystemTime(new Date('2026-11-24T08:16:05Z'));
    expect((await time.step())?.mode).toBe('delta');
    // Same minute, but the base is gone: deltas mean nothing without it.
    expect(await time.dropWindow()).toMatchObject({
      tagName: 'current-time',
      mode: 'snapshot',
      contents: 'UTC: Tuesday, November 24, 2026 at 8:16 AM UTC',
    });
    vi.setSystemTime(new Date('2026-11-24T08:17:05Z'));
    expect((await time.step())?.contents).toBe('UTC: 8:17 AM UTC');
  });

  it('adds a date delta when the day, month or year rolls over', async () => {
    const time = lane(new TimeSignalProvider({ timeZone: 'UTC' }));
    vi.setSystemTime(new Date('2026-12-31T23:50:00Z'));
    expect((await time.step())?.contents).toBe('UTC: Thursday, December 31, 2026 at 11:50 PM UTC');
    vi.setSystemTime(new Date('2027-01-01T00:05:00Z'));
    expect(await time.step()).toMatchObject({
      tagName: 'current-time-update',
      mode: 'delta',
      contents: 'UTC: Friday, January 1, 2027 at 12:05 AM UTC',
      attributes: { changed: 'date' },
      delta: { changed: 'date', rolledOver: ['UTC'] },
    });
    vi.setSystemTime(new Date('2027-01-01T00:15:00Z'));
    const next = await time.step();
    expect(next?.contents).toBe('UTC: 12:15 AM UTC');
    expect(next?.delta).toEqual({ changed: 'time' });
  });

  it('keeps every zone in one tag, one line per zone', async () => {
    const provider = new TimeSignalProvider({ timeZones: ['UTC', 'America/New_York'] });
    expect(provider.getInputProcessors()).toHaveLength(1);
    const time = lane(provider);
    vi.setSystemTime(new Date('2026-11-24T08:15:00Z'));
    expect(await time.step()).toMatchObject({
      id: 'current-time',
      tagName: 'current-time',
      mode: 'snapshot',
      cacheKey: 'time:UTC=2026-11-24T08:15+00:00|America/New_York=2026-11-24T03:15-05:00',
      contents: [
        'UTC: Tuesday, November 24, 2026 at 8:15 AM UTC',
        'America/New_York: Tuesday, November 24, 2026 at 3:15 AM EST',
      ].join('\n'),
      value: { timeZones: ['UTC', 'America/New_York'] },
    });
    vi.setSystemTime(new Date('2026-11-24T08:29:59Z'));
    expect(await time.step()).toBeUndefined();
    vi.setSystemTime(new Date('2026-11-24T08:30:00Z'));
    expect(await time.step()).toMatchObject({
      tagName: 'current-time-update',
      mode: 'delta',
      contents: 'UTC: 8:30 AM UTC\nAmerica/New_York: 3:30 AM EST',
      attributes: { changed: 'time' },
    });
  });

  it('rolls the date in each zone at its own midnight, in the one tag', async () => {
    const time = lane(new TimeSignalProvider({ timeZones: ['UTC', 'America/New_York'] }));
    vi.setSystemTime(new Date('2026-11-24T23:50:00Z'));
    expect((await time.step())?.contents).toBe(
      'UTC: Tuesday, November 24, 2026 at 11:50 PM UTC\nAmerica/New_York: Tuesday, November 24, 2026 at 6:50 PM EST',
    );
    vi.setSystemTime(new Date('2026-11-25T00:00:00Z'));
    expect(await time.step()).toMatchObject({
      contents: 'UTC: Wednesday, November 25, 2026 at 12:00 AM UTC\nAmerica/New_York: 7:00 PM EST',
      attributes: { changed: 'date' },
      delta: { changed: 'date', rolledOver: ['UTC'] },
    });
    vi.setSystemTime(new Date('2026-11-25T05:00:00Z'));
    expect(await time.step()).toMatchObject({
      contents: 'UTC: 5:00 AM UTC\nAmerica/New_York: Wednesday, November 25, 2026 at 12:00 AM EST',
      delta: { changed: 'date', rolledOver: ['America/New_York'] },
    });
  });

  it('moves on when any zone enters a new bucket', async () => {
    // Hourly in UTC and +5:30: UTC turns at :00, Kolkata at :30.
    const time = lane(new TimeSignalProvider({ interval: 'hour', timeZones: ['UTC', 'Asia/Kolkata'] }));
    vi.setSystemTime(new Date('2026-11-24T08:10:00Z'));
    expect((await time.step())?.mode).toBe('snapshot');
    vi.setSystemTime(new Date('2026-11-24T08:29:59Z'));
    expect(await time.step()).toBeUndefined();
    vi.setSystemTime(new Date('2026-11-24T08:30:00Z'));
    expect((await time.step())?.contents).toBe('UTC: 8 AM UTC\nAsia/Kolkata: 2 PM GMT+5:30');
    vi.setSystemTime(new Date('2026-11-24T09:00:00Z'));
    expect((await time.step())?.contents).toBe('UTC: 9 AM UTC\nAsia/Kolkata: 2 PM GMT+5:30');
  });

  it('aligns 15-minute buckets to local wall-clock boundaries in a +5:30 zone', async () => {
    const time = lane(new TimeSignalProvider({ interval: 15 * MINUTE, timeZone: 'Asia/Kolkata' }));
    // 08:14Z is 13:44 IST, bucket 13:30-13:45 local.
    vi.setSystemTime(new Date('2026-11-24T08:14:00Z'));
    expect(await time.step()).toBeDefined();
    vi.setSystemTime(new Date('2026-11-24T08:14:59Z'));
    expect(await time.step()).toBeUndefined();
    // 08:15Z is 13:45 IST: a new local bucket, though 08:15Z is not a UTC quarter-hour of the same bucket.
    vi.setSystemTime(new Date('2026-11-24T08:15:00Z'));
    expect((await time.step())?.contents).toBe('Asia/Kolkata: 1:45 PM GMT+5:30');
  });

  it('formats to the width of the interval', async () => {
    vi.setSystemTime(new Date('2026-11-24T08:59:30Z'));
    const hourly = await lane(new TimeSignalProvider({ interval: 'hour', timeZone: 'America/Los_Angeles' })).step();
    expect(hourly?.contents).toBe('America/Los_Angeles: Tuesday, November 24, 2026 at 12 AM PST');
    const daily = await lane(new TimeSignalProvider({ interval: 'day', timeZone: 'America/Los_Angeles' })).step();
    expect(daily?.contents).toBe('America/Los_Angeles: Tuesday, November 24, 2026 (PST)');
  });

  it('accepts Intl options and a format function as overrides', async () => {
    vi.setSystemTime(new Date('2026-11-24T08:15:30Z'));
    const intlLane = lane(
      new TimeSignalProvider({
        interval: 'minute',
        timeZone: 'UTC',
        locale: 'en-GB',
        format: { dateStyle: 'short', timeStyle: 'short' },
      }),
    );
    expect((await intlLane.step())?.contents).toBe('UTC: 24/11/2026, 08:15');
    // A custom format renders every change in full: the lane can't tell which parts it shows.
    vi.setSystemTime(new Date('2026-11-24T08:16:30Z'));
    expect(await intlLane.step()).toMatchObject({ mode: 'delta', contents: 'UTC: 24/11/2026, 08:16' });
    vi.setSystemTime(new Date('2026-11-24T08:15:30Z'));
    const fn = vi.fn(
      (date: Date, options: { timeZone: string; locale: string }) => `${date.toISOString()} ${options.timeZone}`,
    );
    const custom = await lane(new TimeSignalProvider({ interval: 'minute', timeZone: 'UTC', format: fn })).step();
    expect(custom?.contents).toBe('UTC: 2026-11-24T08:15:30.000Z UTC');
    expect(fn).toHaveBeenCalledWith(expect.any(Date), { timeZone: 'UTC', locale: 'en-US' });
  });

  it('gives each pass of the repeated hour at DST fall-back its own snapshot', async () => {
    const time = lane(new TimeSignalProvider({ interval: 'hour', timeZone: 'America/Los_Angeles' }));
    // 2026-11-01: 01:30 PDT (08:30Z), then the clocks go back and 01:30 PST (09:30Z).
    vi.setSystemTime(new Date('2026-11-01T08:30:00Z'));
    expect((await time.step())?.contents).toBe('America/Los_Angeles: Sunday, November 1, 2026 at 1 AM PDT');
    vi.setSystemTime(new Date('2026-11-01T09:30:00Z'));
    expect((await time.step())?.contents).toBe('America/Los_Angeles: 1 AM PST');
  });

  it('re-announces once when a multi-hour bucket spans DST fall-back', async () => {
    const time = lane(new TimeSignalProvider({ interval: 6 * HOUR, timeZone: 'America/Los_Angeles' }));
    // 2026-11-01, local bucket 00:00-06:00. 00:30 PDT (07:30Z), then the clocks go back at 09:00Z.
    vi.setSystemTime(new Date('2026-11-01T07:30:00Z'));
    expect((await time.step())?.cacheKey).toBe('time:America/Los_Angeles=2026-11-01T00:00-07:00');
    // 02:00 PST (10:00Z): same local bucket, new offset, one extra snapshot with the right time.
    vi.setSystemTime(new Date('2026-11-01T10:00:00Z'));
    const after = await time.step();
    expect(after?.cacheKey).toBe('time:America/Los_Angeles=2026-11-01T00:00-08:00');
    expect(after?.contents).toBe('America/Los_Angeles: 2 AM PST');
    // 04:00 PST (12:00Z): no further snapshot in that bucket.
    vi.setSystemTime(new Date('2026-11-01T12:00:00Z'));
    expect(await time.step()).toBeUndefined();
    // 06:00 PST (14:00Z): the next bucket.
    vi.setSystemTime(new Date('2026-11-01T14:00:00Z'));
    expect((await time.step())?.cacheKey).toBe('time:America/Los_Angeles=2026-11-01T06:00-08:00');
  });

  it('keeps one day bucket across spring-forward', async () => {
    const time = lane(new TimeSignalProvider({ interval: 'day', timeZone: 'America/Los_Angeles' }));
    // 2026-03-08: 01:30 PST (09:30Z), then 03:30 PDT (10:30Z) after the skipped hour.
    vi.setSystemTime(new Date('2026-03-08T09:30:00Z'));
    expect(await time.step()).toBeDefined();
    vi.setSystemTime(new Date('2026-03-08T10:30:00Z'));
    expect(await time.step()).toBeUndefined();
    // Next local day.
    vi.setSystemTime(new Date('2026-03-09T07:00:00Z'));
    expect(await time.step()).toMatchObject({
      cacheKey: 'time:America/Los_Angeles=2026-03-09',
      mode: 'delta',
      contents: 'America/Los_Angeles: Monday, March 9, 2026 (PDT)',
      attributes: { changed: 'date' },
    });
  });

  it('with align: false, measures the interval from the last snapshot, across window loss', async () => {
    const time = lane(new TimeSignalProvider({ interval: 10 * MINUTE, align: false, timeZone: 'UTC' }));
    vi.setSystemTime(new Date('2026-11-24T08:07:00Z'));
    expect(await time.step()).toBeDefined();
    // 08:10 is a wall-clock boundary, but only 3 minutes have passed.
    vi.setSystemTime(new Date('2026-11-24T08:10:00Z'));
    expect(await time.step()).toBeUndefined();
    vi.setSystemTime(new Date('2026-11-24T08:17:00Z'));
    expect((await time.step())?.contents).toBe('UTC: 8:17 AM UTC');
    vi.setSystemTime(new Date('2026-11-24T08:18:00Z'));
    expect((await time.dropWindow())?.mode).toBe('snapshot');
  });

  it('starts a fresh snapshot when the thread last saw a different zone list', async () => {
    // Another agent on the same thread wrote the lane for UTC; London has the same offset in winter.
    vi.setSystemTime(new Date('2026-11-24T08:15:00Z'));
    const time = lane(new TimeSignalProvider({ timeZone: 'UTC' }));
    await time.step();
    const london = new TimeSignalProvider({ timeZone: 'Europe/London' });
    vi.setSystemTime(new Date('2026-11-24T08:15:30Z'));
    expect(await time.step(london)).toMatchObject({
      mode: 'snapshot',
      contents: 'Europe/London: Tuesday, November 24, 2026 at 8:15 AM GMT',
    });
    // Back on London's own base: a time delta in the next bucket, nothing within this one.
    expect(await time.step(london)).toBeUndefined();
    vi.setSystemTime(new Date('2026-11-24T08:30:00Z'));
    expect(await time.step(london)).toMatchObject({ mode: 'delta', contents: 'Europe/London: 8:30 AM GMT' });
    // Adding a zone, reordering, or a different name for the same zone each start over.
    for (const timeZones of [
      ['Europe/London', 'UTC'],
      ['UTC', 'Europe/London'],
      ['Etc/UTC', 'Europe/London'],
    ]) {
      expect((await time.step(new TimeSignalProvider({ timeZones })))?.mode).toBe('snapshot');
    }
  });

  it('with align: false, starts a fresh snapshot for a different zone list inside the interval', async () => {
    vi.setSystemTime(new Date('2026-11-24T08:07:00Z'));
    const time = lane(new TimeSignalProvider({ interval: 10 * MINUTE, align: false, timeZone: 'UTC' }));
    await time.step();
    vi.setSystemTime(new Date('2026-11-24T08:08:00Z'));
    const london = new TimeSignalProvider({ interval: 10 * MINUTE, align: false, timeZone: 'Europe/London' });
    expect(await time.step(london)).toMatchObject({
      mode: 'snapshot',
      contents: 'Europe/London: Tuesday, November 24, 2026 at 8:08 AM GMT',
    });
  });

  it('rejects intervals and time zones it cannot honour', () => {
    expect(() => new TimeSignalProvider({ interval: 0 })).toThrow(/interval/);
    expect(() => new TimeSignalProvider({ interval: 90_000 })).toThrow(/whole minutes/);
    expect(() => new TimeSignalProvider({ interval: 7 * MINUTE })).toThrow(/divide/);
    expect(() => new TimeSignalProvider({ interval: 2 * 24 * HOUR })).toThrow(/divide/);
    expect(() => new TimeSignalProvider({ interval: 90_000, align: false })).not.toThrow();
    expect(() => new TimeSignalProvider({ timeZones: [] })).toThrow(/at least one zone/);
    expect(() => new TimeSignalProvider({ timeZones: ['UTC', 'Etc/UTC'] })).toThrow(/duplicate time zone/);
    expect(() => new TimeSignalProvider({ timeZone: 'UTC', timeZones: ['UTC'] })).toThrow(/not both/);
    expect(() => new TimeSignalProvider({ timeZone: 'Mars/Olympus' })).toThrow(/time zone/);
  });
});

describe('TimeSignalProvider on an agent', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-11-24T08:15:00Z'));
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  /** Steps 1-3 call `wait` (moving the clock a minute), step 4 answers. Records each prompt. */
  function setup(memory: MockMemory | undefined) {
    const prompts: string[] = [];
    let call = 0;
    const model = new MockLanguageModelV2({
      doGenerate: async ({ prompt }) => {
        prompts.push(JSON.stringify(prompt));
        call++;
        const usage = { inputTokens: 1, outputTokens: 1, totalTokens: 2 };
        if (call <= 3) {
          return {
            content: [{ type: 'tool-call', toolCallId: `c${call}`, toolName: 'wait', input: '{}' }],
            finishReason: 'tool-calls',
            usage,
            warnings: [],
          };
        }
        return { content: [{ type: 'text', text: 'done' }], finishReason: 'stop', usage, warnings: [] };
      },
    });
    const wait = createTool({
      id: 'wait',
      description: 'wait a minute',
      inputSchema: z.object({}),
      execute: async () => {
        vi.setSystemTime(new Date(Date.now() + MINUTE));
        return 'ok';
      },
    });
    const agent = new Agent({
      id: 'clock',
      name: 'clock',
      instructions: 'You know the time.',
      model,
      tools: { wait },
      ...(memory ? { memory } : {}),
      signals: [new TimeSignalProvider({ interval: 'minute', timeZone: 'UTC' })],
    });
    new Mastra({ agents: { clock: agent }, storage: new InMemoryStore(), logger: false });
    return { agent, prompts };
  }

  async function timeRows(memory: MockMemory) {
    const { messages } = await memory.recall({ threadId: 'thread-1', resourceId: 'resource-1' });
    return messages
      .filter(message => message.role === 'signal')
      .map(message => mastraDBMessageToSignal(message))
      .filter(signal => signal.tagName === 'current-time' || signal.tagName === 'current-time-update')
      .map(signal => signal.contents);
  }

  it('adds one snapshot then one delta per minute crossed, all in the prompt, newest last', async () => {
    const memory = new MockMemory();
    const { agent, prompts } = setup(memory);
    await agent.generate('what time is it?', {
      memory: { resource: 'resource-1', thread: { id: 'thread-1' } },
      maxSteps: 5,
    });

    const expected = [
      'UTC: Tuesday, November 24, 2026 at 8:15 AM UTC',
      'UTC: 8:16 AM UTC',
      'UTC: 8:17 AM UTC',
      'UTC: 8:18 AM UTC',
    ];
    expect(await timeRows(memory)).toEqual(expected);
    expect(prompts.at(-1)).toContain('<current-time-update changed=\\"time\\">');
    // Each step's prompt carries the snapshot and every delta so far, oldest first.
    const last = prompts.at(-1)!;
    const positions = expected.map(text => last.indexOf(text));
    expect(positions.every(position => position >= 0)).toBe(true);
    expect([...positions].sort((a, b) => a - b)).toEqual(positions);
    expect(prompts[0]).toContain(expected[0]);
    expect(prompts[0]).not.toContain(expected[1]);
  });

  it('adds no row for a second run within the same minute', async () => {
    const memory = new MockMemory();
    const { agent } = setup(memory);
    const target = { memory: { resource: 'resource-1', thread: { id: 'thread-1' } }, maxSteps: 1 };
    await agent.generate('first', target);
    // The first run's `wait` tool moved the clock to 08:16; come back inside 08:15.
    vi.setSystemTime(new Date('2026-11-24T08:15:30Z'));
    await agent.generate('second', target);
    expect(await timeRows(memory)).toEqual(['UTC: Tuesday, November 24, 2026 at 8:15 AM UTC']);
  });

  it('gives a later run a delta while the snapshot is in context, and a fresh snapshot once it is trimmed', async () => {
    const memory = new MockMemory();
    const { agent } = setup(memory);
    const target = { memory: { resource: 'resource-1', thread: { id: 'thread-1' } }, maxSteps: 1 };
    await agent.generate('first', target);
    vi.setSystemTime(new Date('2026-11-24T09:00:00Z'));
    await agent.generate('second', target);
    expect(await timeRows(memory)).toEqual(['UTC: Tuesday, November 24, 2026 at 8:15 AM UTC', 'UTC: 9:00 AM UTC']);

    // A thread whose recalled history no longer reaches the snapshot.
    const trimmed = new MockMemory({ options: { lastMessages: 1 } });
    const { agent: forgetful } = setup(trimmed);
    vi.setSystemTime(new Date('2026-11-24T08:15:00Z'));
    await forgetful.generate('first', target);
    vi.setSystemTime(new Date('2026-11-24T09:00:00Z'));
    await forgetful.generate('second', target);
    expect(await timeRows(trimmed)).toEqual([
      'UTC: Tuesday, November 24, 2026 at 8:15 AM UTC',
      'UTC: Tuesday, November 24, 2026 at 9:00 AM UTC',
    ]);
  });

  it('adds one row per interval, not per zone, when one provider reports two zones', async () => {
    const memory = new MockMemory();
    const model = new MockLanguageModelV2({
      doGenerate: async () => ({
        content: [{ type: 'text', text: 'done' }],
        finishReason: 'stop',
        usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
        warnings: [],
      }),
    });
    const agent = new Agent({
      id: 'two-zones',
      name: 'two-zones',
      instructions: 'You know the time.',
      model,
      memory,
      signals: [new TimeSignalProvider({ timeZones: ['UTC', 'America/New_York'] })],
    });
    new Mastra({ agents: { agent }, storage: new InMemoryStore(), logger: false });
    const target = { memory: { resource: 'resource-1', thread: { id: 'thread-1' } }, maxSteps: 1 };

    await agent.generate('first', target);
    vi.setSystemTime(new Date('2026-11-24T08:20:00Z'));
    await agent.generate('second', target);
    vi.setSystemTime(new Date('2026-11-24T08:29:59Z'));
    await agent.generate('third', target);

    // One snapshot holding both zones for the 08:15 bucket; later runs in that bucket add nothing.
    const snapshot =
      'UTC: Tuesday, November 24, 2026 at 8:15 AM UTC\nAmerica/New_York: Tuesday, November 24, 2026 at 3:15 AM EST';
    expect(await timeRows(memory)).toEqual([snapshot]);

    // The next bucket: one delta covers both zones.
    vi.setSystemTime(new Date('2026-11-24T08:30:00Z'));
    await agent.generate('fourth', target);
    expect(await timeRows(memory)).toEqual([snapshot, 'UTC: 8:30 AM UTC\nAmerica/New_York: 3:30 AM EST']);
  });

  it.each([
    ['2026-11-24T08:15:30Z', true],
    ['2026-11-24T08:30:00Z', true],
    // A frozen clock: both runs read the same instant.
    ['2026-11-24T08:15:00Z', false],
  ] as const)(
    'gives an agent with other zones its own snapshot on a thread another agent wrote (%s, align: %s)',
    async (next, align) => {
      const memory = new MockMemory();
      const model = new MockLanguageModelV2({
        doGenerate: async () => ({
          content: [{ type: 'text', text: 'done' }],
          finishReason: 'stop',
          usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
          warnings: [],
        }),
      });
      const make = (id: string, timeZone: string) =>
        new Agent({
          id,
          name: id,
          instructions: 'Tell the time.',
          model,
          memory,
          signals: [new TimeSignalProvider({ timeZone, align })],
        });
      const utc = make('utc', 'UTC');
      const london = make('london', 'Europe/London');
      new Mastra({ agents: { utc, london }, storage: new InMemoryStore(), logger: false });
      const target = { memory: { resource: 'resource-1', thread: { id: 'thread-1' } }, maxSteps: 1 };

      await utc.generate('first', target);
      vi.setSystemTime(new Date(next));
      await london.generate('second', target);
      const rows = await timeRows(memory);
      expect(rows).toHaveLength(2);
      expect(rows[1]).toMatch(/^Europe\/London: Tuesday, November 24, 2026 at 8:(15|30) AM GMT$/);
    },
  );

  it('rejects a second TimeSignalProvider on one agent, whatever its zones', () => {
    const create = () =>
      new Agent({
        id: 'twice',
        name: 'twice',
        instructions: 'You know the time.',
        model: new MockLanguageModelV2(),
        signals: [
          new TimeSignalProvider({ timeZone: 'UTC', interval: 'minute' }),
          new TimeSignalProvider({ timeZone: 'America/New_York', interval: 'hour' }),
        ],
      });
    expect(create).toThrow('Agent "twice" has two TimeSignalProviders; use one with timeZones');
  });

  it('rejects a second TimeSignalProvider even when both are already connected to other agents', () => {
    const make = (id: string, provider: TimeSignalProvider) =>
      new Agent({
        id,
        name: id,
        instructions: 'You know the time.',
        model: new MockLanguageModelV2(),
        signals: [provider],
      });
    const utc = new TimeSignalProvider({ timeZone: 'UTC' });
    const newYork = new TimeSignalProvider({ timeZone: 'America/New_York' });
    make('utc', utc);
    make('new-york', newYork);
    expect(
      () =>
        new Agent({
          id: 'both',
          name: 'both',
          instructions: 'You know the time.',
          model: new MockLanguageModelV2(),
          signals: [utc, newYork],
        }),
    ).toThrow('Agent "both" has two TimeSignalProviders; use one with timeZones');
  });

  it('needs memory: an agent without it fails like any state lane', async () => {
    const { agent } = setup(undefined);
    await expect(agent.generate('what time is it?', { maxSteps: 1 })).rejects.toThrow(
      'computeStateSignal requires Mastra memory',
    );
  });
});
