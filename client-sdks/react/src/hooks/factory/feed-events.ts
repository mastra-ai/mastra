import type { Factory, FactoryMoveAnswer } from '@mastra/client-js';

export interface FeedEventHandlers {
  /** The board changed. */
  onEvent: () => void;
  onConnected: () => void;
  onMove?: (answer: FactoryMoveAnswer) => void;
}

/**
 * Reads one project's feed until it ends or `signal` aborts. A refusal, or a feed that falls silent, throws a
 * `FactoryRequestError`.
 */
export async function streamFeedEvents(
  factory: Factory,
  handlers: FeedEventHandlers,
  signal: AbortSignal,
): Promise<void> {
  const events = await factory.feedEvents({ signal });
  handlers.onConnected();
  const reader = events.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return;
    if (value.type === 'feed') handlers.onEvent();
    else handlers.onMove?.(value.answer);
  }
}
