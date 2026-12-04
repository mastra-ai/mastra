import type { Factory, FactoryFeedEvent, FactoryMoveAnswer } from '@mastra/client-js';

/** The server pings every 25 s, so a stream this quiet has nobody on the other end and never ends on its own. */
const FEED_SILENCE_LIMIT_MS = 60_000;

export interface FeedEventHandlers {
  /** The board changed. */
  onEvent: () => void;
  onConnected: () => void;
  onMove?: (answer: FactoryMoveAnswer) => void;
}

/** Reads one project's feed until it ends, falls silent or `signal` aborts. A refusal throws a `FactoryRequestError`. */
export async function streamFeedEvents(
  factory: Factory,
  handlers: FeedEventHandlers,
  signal: AbortSignal,
): Promise<void> {
  const silence = new AbortController();
  let silenceTimer: ReturnType<typeof setTimeout> | undefined;
  const heard = () => {
    clearTimeout(silenceTimer);
    silenceTimer = setTimeout(() => silence.abort(), FEED_SILENCE_LIMIT_MS);
  };
  heard();
  const closedOrSilent = AbortSignal.any([signal, silence.signal]);
  try {
    const events = await factory.feedEvents({ signal: closedOrSilent });
    handlers.onConnected();
    // Every event, pings included, says the server is still there.
    const heardEvents = new TransformStream<FactoryFeedEvent, FactoryFeedEvent>({
      transform(event, controller) {
        heard();
        controller.enqueue(event);
      },
    });
    const reader = events.pipeThrough(heardEvents, { signal: closedOrSilent }).getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return;
      if (value.type === 'feed') handlers.onEvent();
      else if (value.type === 'move') handlers.onMove?.(value.answer);
    }
  } finally {
    clearTimeout(silenceTimer);
  }
}
