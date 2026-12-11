import { createSignal, MessageList } from '@mastra/core/agent';
import type { AgentSignalInput, MastraDBMessage } from '@mastra/core/agent';
import { describe, expect, it } from 'vitest';
// Mastra's own implementation, from source, so a change to its reminder text fails these tests.
import { insertTemporalGapMarkers } from '../../../../packages/memory/src/processors/observational-memory/temporal-markers';
import type { HookMessage } from './contracts.js';
import { pinTimeZone, temporalGapHookMessage, temporalGapReminder } from './temporal.js';

const SESSION = 'ses_temporal';
const T0 = Date.UTC(2025, 0, 15, 9, 0, 0);
const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
// A non-UTC zone with no daylight saving time in 2025, so its short name is stable (`GMT-3`).
const ZONE = 'America/Sao_Paulo';

/**
 * A stored unit with one time per part and `createdAt` at the first part. The mirror stamps every
 * part with the unit's `createdAt` and never stores per-part times; these units have them to
 * exercise the guard in `lastTimestampAtOrBefore` and parity with Mastra, which reads part times.
 */
function unit(id: string, role: 'user' | 'assistant', ...partTimes: number[]): MastraDBMessage {
  return {
    id,
    role,
    type: 'text',
    threadId: SESSION,
    resourceId: SESSION,
    createdAt: new Date(partTimes[0]!),
    content: {
      format: 2,
      parts: partTimes.map((createdAt, index) => ({ type: 'text' as const, text: `${id} part ${index}`, createdAt })),
    },
  };
}

/** A unit whose parts carry no timestamp, so only its `createdAt` dates it. */
function bareUnit(id: string, role: 'user' | 'assistant', createdAt: Date): MastraDBMessage {
  return { ...unit(id, role, 0), createdAt, content: { format: 2, parts: [{ type: 'text', text: `${id} text` }] } };
}

/** Text of a hook message, which the plugin builds with one text part. */
function hookText(message: HookMessage): string {
  // `content` is typed per role as a union of part classes; the plugin only builds text parts.
  const [part] = message.content as ReadonlyArray<{ type: string; text?: string }>;
  return part?.text ?? '';
}

/**
 * Runs `fn` with the process time zone set to `zone` and restores it afterwards. Node applies a
 * `process.env.TZ` assignment to `Intl` right away, which is how Mastra's formatter, which only
 * reads the process zone, is pinned to a known zone here.
 */
async function withProcessZone<T>(zone: string, fn: () => T | Promise<T>): Promise<T> {
  const original = process.env.TZ;
  process.env.TZ = zone;
  try {
    return await fn();
  } finally {
    if (original === undefined) delete process.env.TZ;
    else process.env.TZ = original;
  }
}

/**
 * Runs Mastra's processor code on the same units in the process zone {@link ZONE}, with
 * `newestUserId` as the turn's input and everything before it as loaded history, and returns the
 * prompt the model would receive.
 */
async function mastraPrompt(units: MastraDBMessage[], newestUserId: string) {
  return withProcessZone(ZONE, async () => {
    const list = new MessageList({ threadId: SESSION, resourceId: SESSION });
    const index = units.findIndex(u => u.id === newestUserId);
    list.add(
      units.slice(0, index).map(u => structuredClone(u)),
      'memory',
    );
    list.add(structuredClone(units[index]!), 'input');
    const sendSignal = async (input: AgentSignalInput) => list.addSignal(createSignal(input));
    await insertTemporalGapMarkers({ messageList: list, sendSignal });
    return list.get.all.aiV5.prompt().map(message => ({
      role: message.role,
      text:
        typeof message.content === 'string'
          ? message.content
          : message.content.map(part => ('text' in part ? part.text : '')).join(''),
    }));
  });
}

/** The plugin's prompt for the same input, pinned to {@link ZONE}: the reminder inserted before its unit. */
function pluginPrompt(units: MastraDBMessage[], newestUserId: string) {
  const reminder = temporalGapReminder(units, newestUserId, ZONE);
  return units.slice(0, units.findIndex(u => u.id === newestUserId) + 1).flatMap(u => {
    const text = u.content.parts.map(part => ('text' in part ? part.text : '')).join('');
    const own = { role: u.role, text };
    return reminder?.precedesId === u.id
      ? [{ role: 'user', text: hookText(temporalGapHookMessage(reminder)) }, own]
      : [own];
  });
}

/** Only the reminder messages of a prompt. */
function reminders(prompt: Array<{ role: string; text: string }>) {
  return prompt.filter(message => message.text.includes('type="temporal-gap"'));
}

describe('temporal gap reminders match what Mastra Code sends', () => {
  // The previous unit is an assistant reply whose last part ends 5 minutes after it started, so
  // a gap measured from the unit's start instead of its last part would show here.
  const cases: Array<{ name: string; gapMs: number; expected: string | undefined }> = [
    { name: 'a gap one millisecond under 10 minutes gets none', gapMs: 10 * MINUTE - 1, expected: undefined },
    { name: 'a gap of exactly 10 minutes gets one', gapMs: 10 * MINUTE, expected: '10 minutes later' },
    { name: 'minutes round to the nearest minute', gapMs: 44 * MINUTE + 31 * 1000, expected: '45 minutes later' },
    { name: 'hours keep whole minutes', gapMs: 2 * HOUR + 5 * MINUTE + 59 * 1000, expected: '2 hours 5 minutes later' },
    { name: 'an exact hour drops the minutes', gapMs: HOUR, expected: '1 hour later' },
    { name: 'days keep whole hours', gapMs: DAY + 13 * HOUR, expected: '1 day 13 hours later' },
    { name: 'weeks keep whole days', gapMs: 10 * DAY, expected: '1 week 3 days later' },
    { name: 'months keep whole weeks', gapMs: 44 * DAY, expected: '1 month 2 weeks later' },
    { name: 'years keep whole months', gapMs: 425 * DAY, expected: '1 year 2 months later' },
    {
      name: 'a gap of decades still counts years',
      gapMs: 50 * 365 * DAY + 70 * DAY,
      expected: '50 years 2 months later',
    },
  ];

  for (const { name, gapMs, expected } of cases) {
    it(name, async () => {
      const replyEnd = T0 + MINUTE + 5 * MINUTE;
      const units = [
        unit('msg_u1', 'user', T0),
        unit('msg_a1', 'assistant', T0 + MINUTE, replyEnd),
        unit('msg_u2', 'user', replyEnd + gapMs),
      ];

      const ours = pluginPrompt(units, 'msg_u2');
      expect(ours).toEqual(await mastraPrompt(units, 'msg_u2'));
      expect(temporalGapReminder(units, 'msg_u2', ZONE)?.gapText).toBe(expected);
      if (expected) expect(ours.at(-2)!.text).toContain(`>${expected} \u2014 `);
    });
  }

  it('units with no part timestamps are dated by their createdAt', async () => {
    const units = [bareUnit('msg_a1', 'assistant', new Date(T0)), unit('msg_u2', 'user', T0 + 3 * HOUR + 7 * MINUTE)];
    expect(pluginPrompt(units, 'msg_u2')).toEqual(await mastraPrompt(units, 'msg_u2'));
    expect(temporalGapReminder(units, 'msg_u2', ZONE)?.gapText).toBe('3 hours 7 minutes later');

    // Mastra stamps unstamped parts of an input message with the current time when it adds them
    // (stampMessageParts), so a bare user unit is only checked against the plugin's own result.
    const bareUser = [unit('msg_a1', 'assistant', T0), bareUnit('msg_u2', 'user', new Date(T0 + 2 * HOUR))];
    expect(temporalGapReminder(bareUser, 'msg_u2', ZONE)?.gapText).toBe('2 hours later');
  });

  it('reminder markup lists attributes alphabetically and has no id', () => {
    const units = [unit('msg_a1', 'assistant', T0), unit('msg_u2', 'user', T0 + 30 * MINUTE)];
    const message = temporalGapHookMessage(temporalGapReminder(units, 'msg_u2', 'UTC')!);

    expect(message.role).toBe('user');
    expect('id' in message).toBe(false);
    expect(hookText(message)).toMatch(
      new RegExp(
        '^<system-reminder gapMs="1800000" gapText="30 minutes later" precedesMessageId="msg_u2" ' +
          `timestamp="01/15/2025, 9:30\\sAM UTC" timestampMs="${T0 + 30 * MINUTE}" type="temporal-gap">` +
          '30 minutes later \u2014 01/15/2025, 9:30\\sAM UTC</system-reminder>$',
      ),
    );
  });
});

describe('which user message gets a reminder', () => {
  it('the first message of a session gets none', async () => {
    const units = [unit('msg_u1', 'user', T0)];
    expect(temporalGapReminder(units, 'msg_u1', ZONE)).toBeUndefined();
    expect(reminders(await mastraPrompt(units, 'msg_u1'))).toEqual([]);
  });

  it('a gap before an older user message does not put a reminder before the newest one', async () => {
    const units = [
      unit('msg_u1', 'user', T0),
      unit('msg_a1', 'assistant', T0 + MINUTE),
      unit('msg_u2', 'user', T0 + 3 * HOUR),
      unit('msg_a2', 'assistant', T0 + 3 * HOUR + MINUTE),
      unit('msg_u3', 'user', T0 + 3 * HOUR + 5 * MINUTE),
    ];

    expect(temporalGapReminder(units, 'msg_u3', ZONE)).toBeUndefined();
    expect(reminders(await mastraPrompt(units, 'msg_u3'))).toEqual([]);
    // The driver asks about every surviving user unit, and the older one keeps its reminder.
    expect(temporalGapReminder(units, 'msg_u2', ZONE)?.gapText).toBe('2 hours 59 minutes later');
  });

  it('several user messages in a row measure from the one before the newest', async () => {
    const units = [
      unit('msg_a0', 'assistant', T0),
      unit('msg_u1', 'user', T0 + 2 * HOUR),
      unit('msg_u2', 'user', T0 + 2 * HOUR + 30 * 1000),
    ];

    expect(temporalGapReminder(units, 'msg_u2', ZONE)).toBeUndefined();
    expect(reminders(await mastraPrompt(units, 'msg_u2'))).toEqual([]);

    const later = [...units.slice(0, 2), unit('msg_u2', 'user', T0 + 2 * HOUR + 15 * MINUTE)];
    expect(pluginPrompt(later, 'msg_u2')).toEqual(await mastraPrompt(later, 'msg_u2'));
    expect(temporalGapReminder(later, 'msg_u2', ZONE)?.gapText).toBe('15 minutes later');
  });

  it('equal or decreasing timestamps get none', async () => {
    const equal = [unit('msg_a1', 'assistant', T0), unit('msg_u2', 'user', T0)];
    expect(temporalGapReminder(equal, 'msg_u2', ZONE)).toBeUndefined();
    expect(reminders(await mastraPrompt(equal, 'msg_u2'))).toEqual([]);

    const decreasing = [unit('msg_a1', 'assistant', T0 + HOUR), unit('msg_u2', 'user', T0)];
    expect(temporalGapReminder(decreasing, 'msg_u2', ZONE)).toBeUndefined();
  });

  it('an assistant unit or an unknown id gets none', () => {
    const units = [unit('msg_u1', 'user', T0), unit('msg_a1', 'assistant', T0 + HOUR)];
    expect(temporalGapReminder(units, 'msg_a1', ZONE)).toBeUndefined();
    expect(temporalGapReminder(units, 'msg_missing', ZONE)).toBeUndefined();
  });

  it('a stored temporal marker is skipped when finding the previous message', async () => {
    const marker = unit('__temporal_gap_old', 'user', T0 + 2 * HOUR - 5);
    const units = [unit('msg_a1', 'assistant', T0), marker, unit('msg_u2', 'user', T0 + 2 * HOUR)];
    expect(temporalGapReminder(units, 'msg_u2', ZONE)?.gapText).toBe('2 hours later');
    expect(pluginPrompt(units, 'msg_u2')).toEqual(await mastraPrompt(units, 'msg_u2'));
  });
});

describe('the reminder never throws into the context hook', () => {
  it('an invalid date gives none', () => {
    const units = [bareUnit('msg_a1', 'assistant', new Date(T0)), bareUnit('msg_u2', 'user', new Date('not a date'))];
    expect(temporalGapReminder(units, 'msg_u2', ZONE)).toBeUndefined();
  });

  it('a timestamp past the Date range gives none', () => {
    const units = [unit('msg_a1', 'assistant', T0), unit('msg_u2', 'user', 1e17)];
    expect(temporalGapReminder(units, 'msg_u2', ZONE)).toBeUndefined();
  });
});

describe('the reminder stays the same for the whole session', () => {
  it('is identical on every step as assistant units are appended, and after a restart', () => {
    const history = [unit('msg_u1', 'user', T0), unit('msg_a1', 'assistant', T0 + MINUTE)];
    const user = unit('msg_u2', 'user', T0 + 4 * HOUR);
    const step0 = temporalGapHookMessage(temporalGapReminder([...history, user], 'msg_u2', ZONE)!);

    const steps = [
      [...history, user, unit('msg_a2', 'assistant', T0 + 4 * HOUR + 2)],
      [...history, user, unit('msg_a2', 'assistant', T0 + 4 * HOUR + 2), unit('msg_a3', 'assistant', T0 + 5 * HOUR)],
    ];
    for (const units of steps) {
      expect(temporalGapHookMessage(temporalGapReminder(units, 'msg_u2', ZONE)!)).toEqual(step0);
    }

    // A restarted process reads the units back from storage as new objects.
    const reread = structuredClone(steps[1]!);
    expect(temporalGapHookMessage(temporalGapReminder(reread, 'msg_u2', ZONE)!)).toEqual(step0);
  });

  it('a previous unit that gains a later part keeps the reminder of a queued user message', () => {
    // a1 is still running when u2 is queued; a1's next part lands after u2 was stored.
    const u2 = unit('msg_u2', 'user', T0 + 15 * MINUTE);
    const before = [unit('msg_a1', 'assistant', T0, T0 + MINUTE), u2];
    const after = [unit('msg_a1', 'assistant', T0, T0 + MINUTE, T0 + 20 * MINUTE), u2];

    const first = temporalGapReminder(before, 'msg_u2', ZONE);
    expect(first?.gapText).toBe('14 minutes later');
    expect(temporalGapReminder(after, 'msg_u2', ZONE)).toEqual(first);
  });

  it('a previous unit whose parts all come after the user message gives none', async () => {
    // createdAt alone would put a1 15 minutes before u2, but its only part is 15 minutes after.
    const a1 = { ...unit('msg_a1', 'assistant', T0 + 30 * MINUTE), createdAt: new Date(T0) };
    const units = [a1, unit('msg_u2', 'user', T0 + 15 * MINUTE)];

    expect(temporalGapReminder(units, 'msg_u2', ZONE)).toBeUndefined();
    expect(reminders(await mastraPrompt(units, 'msg_u2'))).toEqual([]);
  });

  it('gives the same text whatever the process time zone is', async () => {
    const units = [unit('msg_a1', 'assistant', T0), unit('msg_u2', 'user', T0 + HOUR)];
    const inUtc = await withProcessZone('UTC', () => temporalGapReminder(units, 'msg_u2', ZONE));
    const inTokyo = await withProcessZone('Asia/Tokyo', () => temporalGapReminder(units, 'msg_u2', ZONE));

    expect(inTokyo).toEqual(inUtc);
    expect(inUtc?.text).toMatch(/^1 hour later \u2014 01\/15\/2025, 7:00\sAM GMT-3$/);
  });
});

describe('pinTimeZone', () => {
  it('keeps a zone Intl accepts', () => {
    expect(pinTimeZone(ZONE)).toBe(ZONE);
    expect(pinTimeZone('UTC')).toBe('UTC');
  });

  it('turns an unknown or missing zone into UTC, which the reminder also uses for it', () => {
    expect(pinTimeZone('Not/AZone')).toBe('UTC');
    expect(pinTimeZone(undefined)).toBe('UTC');
    expect(pinTimeZone('')).toBe('UTC');

    const units = [unit('msg_a1', 'assistant', T0), unit('msg_u2', 'user', T0 + HOUR)];
    expect(temporalGapReminder(units, 'msg_u2', 'Not/AZone')).toEqual(temporalGapReminder(units, 'msg_u2', 'UTC'));
  });
});
