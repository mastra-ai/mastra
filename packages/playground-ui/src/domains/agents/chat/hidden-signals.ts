import type { MastraDBMessage } from '@mastra/core/agent/message-list';
import { isRecord } from '@/domains/chat/messages/signal-data';

/**
 * The names a signal row answers to: its tag, the state it writes (a state's snapshots and updates
 * carry different tags but one id), and a notification's kind.
 */
function signalNames(message: MastraDBMessage): string[] {
  if (message.role !== 'signal') return [];
  const signal = message.content.metadata?.signal;
  if (!isRecord(signal)) return [];
  const metadata = isRecord(signal.metadata) ? signal.metadata : {};
  const state = isRecord(metadata.state) ? metadata.state : {};
  const notification = isRecord(metadata.notification) ? metadata.notification : {};
  const attributes = isRecord(signal.attributes) ? signal.attributes : {};
  return [signal.tagName, state.id, notification.kind, attributes.kind].filter(
    (name): name is string => typeof name === 'string',
  );
}

/**
 * The transcript without the signal rows named in `hidden`. The model still receives them and
 * every message is still stored; the chat just doesn't draw them.
 */
export function withoutHiddenSignals(messages: MastraDBMessage[], hidden: readonly string[]): MastraDBMessage[] {
  if (hidden.length === 0) return messages;
  const names = new Set(hidden);
  return messages.filter(message => !signalNames(message).some(name => names.has(name)));
}
