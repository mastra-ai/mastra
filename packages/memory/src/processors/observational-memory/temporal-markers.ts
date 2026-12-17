import type { MastraDBMessage } from '@mastra/core/agent';
import type { ProcessInputStepArgs } from '@mastra/core/processors';

import { formatTemporalGap, formatTemporalTimestamp, getMessagePartTimestamp, isTemporalGapMarker } from './date-utils';
import { getObservableMessages } from './message-utils';

export const TEMPORAL_GAP_REMINDER_TYPE = 'temporal-gap';

function getTemporalGapReminderText(gapText: string, timestamp: number, timeZone?: string): string {
  return `${gapText} — ${formatTemporalTimestamp(new Date(timestamp), timeZone)}`;
}

function getTemporalGapReminderMetadata(
  message: MastraDBMessage,
  gapText: string,
  gapMs: number,
  timestamp: number,
  timeZone?: string,
) {
  const formattedTimestamp = formatTemporalTimestamp(new Date(timestamp), timeZone);

  return {
    reminderType: TEMPORAL_GAP_REMINDER_TYPE,
    gapText,
    gapMs,
    timestamp: formattedTimestamp,
    timestampMs: timestamp,
    precedesMessageId: message.id,
    systemReminder: {
      type: TEMPORAL_GAP_REMINDER_TYPE,
      message: getTemporalGapReminderText(gapText, timestamp, timeZone),
      gapText,
      gapMs,
      timestamp: formattedTimestamp,
      timestampMs: timestamp,
      precedesMessageId: message.id,
    },
  };
}

function getTemporalGapReminderAttributes(
  message: MastraDBMessage,
  gapText: string,
  gapMs: number,
  timestamp: number,
  timeZone?: string,
) {
  return {
    type: TEMPORAL_GAP_REMINDER_TYPE,
    gapText,
    gapMs,
    timestamp: formatTemporalTimestamp(new Date(timestamp), timeZone),
    timestampMs: timestamp,
    precedesMessageId: message.id,
  };
}

function isTemporalGapMarkerForMessage(message: MastraDBMessage, targetMessageId: string): boolean {
  if (!isTemporalGapMarker(message)) {
    return false;
  }

  const metadata = message.content.metadata as
    | {
        precedesMessageId?: unknown;
        systemReminder?: { type?: unknown; precedesMessageId?: unknown };
      }
    | undefined;

  if (metadata?.precedesMessageId === targetMessageId) {
    return true;
  }

  return (
    metadata?.systemReminder?.type === TEMPORAL_GAP_REMINDER_TYPE &&
    metadata.systemReminder.precedesMessageId === targetMessageId
  );
}

export async function insertTemporalGapMarkers({
  messageList,
  sendSignal,
}: Pick<ProcessInputStepArgs, 'messageList' | 'sendSignal'>): Promise<void> {
  const inputMessages = messageList.get.input.db().filter((message): message is MastraDBMessage => Boolean(message));
  const latestInputMessage = inputMessages.at(-1);

  if (!latestInputMessage || isTemporalGapMarker(latestInputMessage)) {
    return;
  }

  const allMessages = getObservableMessages(messageList).filter((message): message is MastraDBMessage =>
    Boolean(message),
  );
  const latestInputIndex = allMessages.findIndex(message => message.id === latestInputMessage.id);

  if (latestInputIndex <= 0) {
    return;
  }

  if (allMessages.some(message => isTemporalGapMarkerForMessage(message, latestInputMessage.id))) {
    return;
  }

  let previousNonMarker: MastraDBMessage | undefined;
  for (let index = latestInputIndex - 1; index >= 0; index--) {
    const candidate = allMessages[index];
    if (candidate && !isTemporalGapMarker(candidate)) {
      previousNonMarker = candidate;
      break;
    }
  }

  if (!previousNonMarker) {
    return;
  }

  const reminder = getTemporalGapReminder(previousNonMarker, latestInputMessage);

  if (!reminder) {
    return;
  }

  await sendSignal?.({
    id: `__temporal_gap_${crypto.randomUUID()}`,
    type: 'reactive',
    tagName: 'system-reminder',
    contents: reminder.contents,
    createdAt: new Date(reminder.timestamp - 1),
    acceptedAt: new Date(reminder.timestamp),
    attributes: reminder.attributes,
    metadata: reminder.metadata,
  });
}

/** A time-gap reminder built by {@link getTemporalGapReminder}. */
export type TemporalGapReminder = {
  /** Time of the first part of the message the reminder precedes, in milliseconds. */
  timestamp: number;
  /** The reminder text: the gap and the formatted time of the message. */
  contents: string;
  /** Attributes of the `system-reminder` signal. */
  attributes: {
    type: string;
    gapText: string;
    gapMs: number;
    /** `timestampMs` formatted in the requested time zone. */
    timestamp: string;
    timestampMs: number;
    precedesMessageId: string;
  };
  /** Metadata stored with the signal: the attributes, with `type` as `reminderType`, plus the text in `systemReminder`. */
  metadata: {
    reminderType: string;
    gapText: string;
    gapMs: number;
    timestamp: string;
    timestampMs: number;
    precedesMessageId: string;
    systemReminder: {
      type: string;
      message: string;
      gapText: string;
      gapMs: number;
      timestamp: string;
      timestampMs: number;
      precedesMessageId: string;
    };
  };
};

/**
 * The time-gap reminder to show before `message` when enough time passed since `previous`, or
 * `undefined` when the gap is too short or either time is not a valid date. Times are formatted in
 * `timeZone`, or in the process time zone when unset or not recognized.
 */
export function getTemporalGapReminder(
  previous: MastraDBMessage,
  message: MastraDBMessage,
  timeZone?: string,
): TemporalGapReminder | undefined {
  const timestamp = getMessagePartTimestamp(message, 'first');
  const previousTimestamp = getMessagePartTimestamp(previous, 'last');
  // `new Date()` rejects NaN, infinities and finite values past the Date range alike.
  if (Number.isNaN(new Date(timestamp).getTime()) || Number.isNaN(new Date(previousTimestamp).getTime())) {
    return undefined;
  }
  const gapMs = timestamp - previousTimestamp;
  const gapText = formatTemporalGap(gapMs);

  if (!gapText) {
    return undefined;
  }

  return {
    timestamp,
    contents: getTemporalGapReminderText(gapText, timestamp, timeZone),
    attributes: getTemporalGapReminderAttributes(message, gapText, gapMs, timestamp, timeZone),
    metadata: getTemporalGapReminderMetadata(message, gapText, gapMs, timestamp, timeZone),
  };
}
