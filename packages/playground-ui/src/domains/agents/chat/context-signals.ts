import type { MastraDBMessage } from '@mastra/core/agent/message-list';
import { getSignalType, getTaskSignalData, toReactiveSignalData } from '@/domains/chat/messages/signal-data';
import { getClientMessageKey } from '@/ds/components/ThreadRail/thread-rail-turns';

type MessagePart = MastraDBMessage['content']['parts'][number];

/** A state signal the agent was given as context, such as its knowledge scopes. Task lists draw in the task panel. */
const isContextSignal = (message: MastraDBMessage): boolean =>
  message.role === 'signal' && getSignalType(message) === 'state' && !getTaskSignalData(toReactiveSignalData(message));

const signalPart = (signal: MastraDBMessage): MessagePart => ({
  type: 'data-signal',
  data: toReactiveSignalData(signal),
});

// Keyed by message so a settled row keeps its identity, and its memoized render, while a later reply streams.
const standaloneCache = new WeakMap<MastraDBMessage, MastraDBMessage>();
const replyCache = new WeakMap<MastraDBMessage, { signals: MastraDBMessage[]; reply: MastraDBMessage }>();

/** A context signal with no reply after it yet: one row of its own, with no message actions under it. */
const standalone = (signal: MastraDBMessage): MastraDBMessage => {
  const cached = standaloneCache.get(signal);
  if (cached) return cached;
  const shown: MastraDBMessage = {
    ...signal,
    role: 'assistant',
    content: { ...signal.content, parts: [signalPart(signal)] },
  };
  standaloneCache.set(signal, shown);
  return shown;
};

const sameSignals = (a: MastraDBMessage[], b: MastraDBMessage[]) =>
  a.length === b.length && a.every((signal, index) => signal === b[index]);

/**
 * The reply with the context signals that led into it as its first rows. It takes the first signal's row key, so
 * the row the signal already drew on its own stays mounted as the reply streams into it instead of being replaced.
 */
const leadingInto = (reply: MastraDBMessage, signals: MastraDBMessage[]): MastraDBMessage => {
  const cached = replyCache.get(reply);
  if (cached && sameSignals(cached.signals, signals)) return cached.reply;
  const [first] = signals;
  const shown: MastraDBMessage = {
    ...reply,
    content: {
      ...reply.content,
      metadata: { ...reply.content.metadata, clientMessageId: first ? getClientMessageKey(first) : undefined },
      parts: [...signals.map(signalPart), ...reply.content.parts],
    },
  };
  replyCache.set(reply, { signals, reply: shown });
  return shown;
};

/**
 * The transcript with each run of context signals drawn as the first rows of the assistant reply right after it,
 * beside that reply's tool calls, instead of as messages of their own. A run with anything else after it (a user
 * message, another kind of signal, the end of the thread) stays where it is, as rows without message actions.
 * Returns new message objects for the ones it changes; the messages passed in, and what is stored, are left as they are.
 */
export function withContextSignalsInReplies(messages: MastraDBMessage[]): MastraDBMessage[] {
  const shown: MastraDBMessage[] = [];
  let pending: MastraDBMessage[] = [];
  for (const message of messages) {
    if (isContextSignal(message)) {
      pending.push(message);
      continue;
    }
    if (message.role === 'assistant' && pending.length > 0) {
      shown.push(leadingInto(message, pending));
    } else {
      shown.push(...pending.map(standalone), message);
    }
    pending = [];
  }
  shown.push(...pending.map(standalone));
  return shown;
}
