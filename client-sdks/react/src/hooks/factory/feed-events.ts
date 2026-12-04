import { FactoryRequestError } from '@mastra/client-js';
import type { Factory } from '@mastra/client-js';

import { readSSE } from './read-sse';
import { parseMoveAnswer } from './submitted-moves';
import type { MoveAnswer } from './submitted-moves';

/** The server pings every 25 s, so a stream this quiet has nobody on the other end and never ends on its own. */
const FEED_SILENCE_LIMIT_MS = 60_000;

export interface FeedEventHandlers {
  /** The board changed. */
  onEvent: () => void;
  onConnected: () => void;
  onMove?: (answer: MoveAnswer) => void;
}

/** Reads one project's feed until it ends, falls silent or `signal` aborts. A refusal throws a {@link FactoryRequestError}. */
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
    const response = await factory.feedEvents({ signal: closedOrSilent });
    if (!response.body) {
      throw new FactoryRequestError(response.status, response.statusText, 'The feed stream has no body.');
    }
    handlers.onConnected();
    const heardBytes = new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        heard();
        controller.enqueue(chunk);
      },
    });
    await readSSE(response.body.pipeThrough(heardBytes, { signal: closedOrSilent }), (event, data) => {
      if (event === 'feed') handlers.onEvent();
      if (event === 'move') {
        const answer = parseMoveAnswer(data);
        if (answer) handlers.onMove?.(answer);
      }
    });
  } finally {
    clearTimeout(silenceTimer);
  }
}
