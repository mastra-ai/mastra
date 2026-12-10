import { createSignal, MessageList } from '@mastra/core/agent';
import type { AgentSignalInput, MastraDBMessage } from '@mastra/core/agent';
import { describe, expect, it } from 'vitest';
// Mastra's own implementation, from source, so the plugin's text is checked against what Mastra
// Code sends rather than against a copy of the expected strings.
import { insertTemporalGapMarkers } from '../../../../packages/memory/src/processors/observational-memory/temporal-markers';
import type { HookMessage } from './contracts.js';
import { temporalGapHookMessage, temporalGapReminder } from './temporal.js';

const SESSION = 'ses_temporal';
const T0 = Date.UTC(2025, 0, 15, 9, 0, 0);
const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/** A stored unit as the mirror writes it: every part stamped, `createdAt` at the first part. */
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

/** Text of a hook message, which the plugin builds with one text part. */
function hookText(message: HookMessage): string {
  const [part] = message.content as ReadonlyArray<{ type: string; text?: string }>;
  return part?.text ?? '';
}

/**
 * Runs Mastra's processor code on the same units, with `newestUserId` as the turn's input and
 * everything before it as loaded history, and returns the prompt the model would receive.
 */
async function mastraPrompt(units: MastraDBMessage[], newestUserId: string) {
  const list = new MessageList({ threadId: SESSION, resourceId: SESSION });
  const index = units.findIndex(u => u.id === newestUserId);
  list.add(
    units.slice(0, index).map(u => structuredClone(u)),
    'memory',
  );
  list.add(structuredClone(units[index]!), 'input');
  const sendSignal = async (input: AgentSignalInput) => list.addSignal(createSignal(input));
  await insertTemporalGapMarkers({ messageList: list, sendSignal } as Parameters<typeof insertTemporalGapMarkers>[0]);
  return list.get.all.aiV5.prompt().map(message => ({
    role: message.role,
    text:
      typeof message.content === 'string'
        ? message.content
        : message.content.map(part => ('text' in part ? part.text : '')).join(''),
  }));
}

/** The plugin's prompt for the same input: units as user text, the reminder inserted before its unit. */
function pluginPrompt(units: MastraDBMessage[], newestUserId: string) {
  const reminder = temporalGapReminder(units, newestUserId);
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
      expect(temporalGapReminder(units, 'msg_u2')?.gapText).toBe(expected);
      if (expected) expect(ours.at(-2)!.text).toContain(`>${expected} \u2014 `);
    });
  }

  it('wraps the reminder in the same system-reminder tag and attributes', () => {
    const units = [unit('msg_a1', 'assistant', T0), unit('msg_u2', 'user', T0 + 30 * MINUTE)];
    const reminder = temporalGapReminder(units, 'msg_u2', { timeZone: 'UTC' })!;
    const message = temporalGapHookMessage(reminder);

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
    expect(temporalGapReminder(units, 'msg_u1')).toBeUndefined();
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

    expect(temporalGapReminder(units, 'msg_u3')).toBeUndefined();
    expect(reminders(await mastraPrompt(units, 'msg_u3'))).toEqual([]);
    // The older message keeps its own reminder when asked about, as Mastra stored it in its turn.
    expect(temporalGapReminder(units, 'msg_u2')?.gapText).toBe('2 hours 59 minutes later');
  });

  it('several user messages in a row measure from the one before the newest', async () => {
    const units = [
      unit('msg_a0', 'assistant', T0),
      unit('msg_u1', 'user', T0 + 2 * HOUR),
      unit('msg_u2', 'user', T0 + 2 * HOUR + 30 * 1000),
    ];

    expect(temporalGapReminder(units, 'msg_u2')).toBeUndefined();
    expect(reminders(await mastraPrompt(units, 'msg_u2'))).toEqual([]);

    const later = [...units.slice(0, 2), unit('msg_u2', 'user', T0 + 2 * HOUR + 15 * MINUTE)];
    expect(pluginPrompt(later, 'msg_u2')).toEqual(await mastraPrompt(later, 'msg_u2'));
    expect(temporalGapReminder(later, 'msg_u2')?.gapText).toBe('15 minutes later');
  });

  it('an assistant unit or an unknown id gets none', () => {
    const units = [unit('msg_u1', 'user', T0), unit('msg_a1', 'assistant', T0 + HOUR)];
    expect(temporalGapReminder(units, 'msg_a1')).toBeUndefined();
    expect(temporalGapReminder(units, 'msg_missing')).toBeUndefined();
  });

  it('a stored temporal marker is skipped when finding the previous message', () => {
    const marker = unit('__temporal_gap_msg_u2', 'user', T0 + 2 * HOUR - 1);
    const units = [unit('msg_a1', 'assistant', T0), marker, unit('msg_u2', 'user', T0 + 2 * HOUR)];
    expect(temporalGapReminder(units, 'msg_u2')?.gapText).toBe('2 hours later');
  });
});

describe('the reminder stays the same for the whole turn', () => {
  it('is identical on every step as assistant units are appended, and after a restart', () => {
    const history = [unit('msg_u1', 'user', T0), unit('msg_a1', 'assistant', T0 + MINUTE)];
    const user = unit('msg_u2', 'user', T0 + 4 * HOUR);
    const step0 = temporalGapHookMessage(temporalGapReminder([...history, user], 'msg_u2')!);

    const steps = [
      [...history, user, unit('msg_a2', 'assistant', T0 + 4 * HOUR + 2)],
      [...history, user, unit('msg_a2', 'assistant', T0 + 4 * HOUR + 2), unit('msg_a3', 'assistant', T0 + 5 * HOUR)],
    ];
    for (const units of steps) {
      expect(temporalGapHookMessage(temporalGapReminder(units, 'msg_u2')!)).toEqual(step0);
    }

    // A restarted process reads the units back from storage as new objects.
    const reread = structuredClone(steps[1]!);
    expect(temporalGapHookMessage(temporalGapReminder(reread, 'msg_u2')!)).toEqual(step0);
  });
});

describe('time zone', () => {
  it('formats in the given zone and falls back to the process zone for an unknown one', () => {
    const units = [unit('msg_a1', 'assistant', T0), unit('msg_u2', 'user', T0 + HOUR)];
    expect(temporalGapReminder(units, 'msg_u2', { timeZone: 'America/New_York' })?.timestamp).toMatch(
      /^01\/15\/2025, 5:00\sAM EST$/,
    );
    expect(temporalGapReminder(units, 'msg_u2', { timeZone: 'Not/AZone' })?.timestamp).toBe(
      temporalGapReminder(units, 'msg_u2')?.timestamp,
    );
  });
});
