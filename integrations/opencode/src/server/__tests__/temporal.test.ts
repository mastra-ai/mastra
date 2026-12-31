import { createSignal, MessageList } from '@mastra/core/agent';
import type { AgentSignalInput, MastraDBMessage } from '@mastra/core/agent';
import type { SessionRequestMessage } from '@opencode/plugin/promise/session';
// Mastra's own implementation, from source, so a change to its reminder text fails these tests.
import { describe, expect, it } from 'vitest';
import { insertTemporalGapMarkers } from '../../../../../packages/memory/src/processors/observational-memory/temporal-markers';
import { temporalGapHookMessage } from '../temporal.js';

const SESSION = 'ses_temporal';
const T0 = Date.UTC(2025, 0, 15, 9, 0, 0);
const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;
// No daylight saving time in 2025, so its short name is stable (`GMT-3`).
const ZONE = 'America/Sao_Paulo';

// The mirror stamps every part with the unit's time; per-part times here exercise the guard.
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

function hookText(message: SessionRequestMessage): string {
  // `content` is a union of part classes per role; the plugin only builds text parts.
  const [part] = message.content as ReadonlyArray<{ type: string; text?: string }>;
  return part?.text ?? '';
}

// Node applies a `process.env.TZ` change to `Intl` at once; Mastra's formatter reads only the process zone.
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

function pluginPrompt(units: MastraDBMessage[], newestUserId: string) {
  const index = units.findIndex(u => u.id === newestUserId);
  const reminder = temporalGapHookMessage(units[index - 1]!, units[index]!, ZONE);
  return units.slice(0, index + 1).flatMap(u => {
    const text = u.content.parts.map(part => ('text' in part ? part.text : '')).join('');
    const own = { role: u.role, text };
    return reminder && u.id === newestUserId ? [{ role: 'user', text: hookText(reminder) }, own] : [own];
  });
}

function reminderText(units: MastraDBMessage[]) {
  const reminder = temporalGapHookMessage(units.at(-2)!, units.at(-1)!, ZONE);
  return reminder && hookText(reminder).match(/>([^<]*)<\/system-reminder>/)?.[1];
}

describe('temporal gap reminders match what Mastra Code sends', () => {
  // The previous reply's last part ends 5 minutes after its first, so the gap must start there.
  it.each([
    { gapMs: 10 * MINUTE - 1, expected: undefined },
    { gapMs: 10 * MINUTE, expected: '10 minutes later' },
    { gapMs: 2 * HOUR + 5 * MINUTE + 59 * 1000, expected: '2 hours 5 minutes later' },
  ])('a gap of $gapMs ms gives $expected', async ({ gapMs, expected }) => {
    const replyEnd = T0 + MINUTE + 5 * MINUTE;
    const units = [
      unit('msg_u1', 'user', T0),
      unit('msg_a1', 'assistant', T0 + MINUTE, replyEnd),
      unit('msg_u2', 'user', replyEnd + gapMs),
    ];

    expect(pluginPrompt(units, 'msg_u2')).toEqual(await mastraPrompt(units, 'msg_u2'));
    expect(reminderText(units)?.split(' \u2014 ')[0]).toBe(expected);
  });
});

describe('the reminder stays the same for the whole session', () => {
  it('a previous unit whose parts all come after the user message gives none', async () => {
    // createdAt alone would put a1 15 minutes before u2, but its only part is 15 minutes after.
    const a1 = { ...unit('msg_a1', 'assistant', T0 + 30 * MINUTE), createdAt: new Date(T0) };
    const units = [a1, unit('msg_u2', 'user', T0 + 15 * MINUTE)];

    expect(reminderText(units)).toBeUndefined();
    const prompt = await mastraPrompt(units, 'msg_u2');
    expect(prompt.filter(message => message.text.includes('type="temporal-gap"'))).toEqual([]);
    // Nor does a part time past the Date range.
    expect(reminderText([unit('msg_a1', 'assistant', T0), unit('msg_u2', 'user', 1e17)])).toBeUndefined();
  });

  it('gives the same text whatever the process time zone is', async () => {
    const units = [unit('msg_a1', 'assistant', T0), unit('msg_u2', 'user', T0 + HOUR)];
    const inUtc = await withProcessZone('UTC', () => temporalGapHookMessage(units[0]!, units[1]!, ZONE));
    const inTokyo = await withProcessZone('Asia/Tokyo', () => temporalGapHookMessage(units[0]!, units[1]!, ZONE));

    expect(inTokyo).toEqual(inUtc);
    expect(reminderText(units)).toMatch(/^1 hour later \u2014 01\/15\/2025, 7:00\sAM GMT-3$/);
  });
});
