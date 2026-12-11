import type { MastraDBMessage } from '@mastra/core/agent/message-list';
import { isRecord } from '@/domains/chat/messages/signal-data';
import { isOmPart } from '@/domains/chat/om/om-parts-converter';

/** The state lane `TimeSignalProvider` writes; its snapshots and updates both carry this id. */
const CURRENT_TIME_STATE_ID = 'current-time';

const isCurrentTimeSignal = (message: MastraDBMessage): boolean => {
  if (message.role !== 'signal') return false;
  const signal = message.content.metadata?.signal;
  if (!isRecord(signal) || signal.type !== 'state' || !isRecord(signal.metadata)) return false;
  const state = signal.metadata.state;
  return isRecord(state) && state.id === CURRENT_TIME_STATE_ID;
};

// Keyed by message so a settled row keeps its identity, and its memoized render, while a reply streams.
const withoutOmPartsCache = new WeakMap<MastraDBMessage, MastraDBMessage | undefined>();

const withoutOmParts = (message: MastraDBMessage): MastraDBMessage | undefined => {
  if (withoutOmPartsCache.has(message)) return withoutOmPartsCache.get(message);
  const parts = message.content.parts.filter(part => !isOmPart(part));
  // A message that carried only memory markers has nothing left to draw.
  const result = parts.every(part => part.type === 'step-start')
    ? undefined
    : { ...message, content: { ...message.content, parts } };
  withoutOmPartsCache.set(message, result);
  return result;
};

/**
 * The transcript without memory activity: Observational Memory markers and the `current-time` signal.
 * Returns new message objects for the ones it changes; the messages passed in, and what is stored, are left as they are.
 */
export function withoutMemoryActivity(messages: MastraDBMessage[]): MastraDBMessage[] {
  return messages.flatMap(message => {
    if (isCurrentTimeSignal(message)) return [];
    if (!Array.isArray(message.content?.parts) || !message.content.parts.some(isOmPart)) return [message];
    return withoutOmParts(message) ?? [];
  });
}
