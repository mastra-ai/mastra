import type { ConversationTask } from './tasks';
import type { ConversationMessage } from './types';
export type ConversationEvent =
  | { type: 'turn.failed'; messageId: string; error: unknown }
  | { type: 'message.created'; message: ConversationMessage }
  /** A message in one of this conversation's threads. */
  | { type: 'thread.message.created'; threadId: string; message: ConversationMessage }
  | { type: 'message.delta'; handle: string; text: string }
  | { type: 'participant.started' | 'participant.finished'; handle: string }
  | { type: 'task.updated'; task: ConversationTask }
  | { type: 'human.requested'; handle: string; messageId: string; question: string }
  | {
      type: 'participant.checked';
      handle: string;
      messageId: string;
      reply: boolean;
      probability?: number;
      error?: unknown;
    }
  | { type: 'handoff'; from: string; to: string; reason?: string }
  | { type: 'thread.created' | 'thread.resolved'; threadId: string };
type Listener = (event: ConversationEvent) => void;
export class ConversationEvents {
  #listeners = new Set<Listener>();
  subscribe = (listener: Listener) => {
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  };
  emit(event: ConversationEvent) {
    for (const listener of this.#listeners) {
      try {
        listener(event);
      } catch (error) {
        console.error('Conversation subscriber failed', error);
      }
    }
  }
}
