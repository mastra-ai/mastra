import type { AgentControllerEvent } from '@mastra/client-js';
import { http, HttpResponse } from 'msw';

export function modelFallbackStream(api: string) {
  const encoder = new TextEncoder();
  let onConnect: (controller: ReadableStreamDefaultController<Uint8Array>) => void;
  const connected = new Promise<ReadableStreamDefaultController<Uint8Array>>(resolve => {
    onConnect = resolve;
  });
  return {
    handler: http.get(
      `${api}/sessions/:sessionId/stream`,
      () =>
        new HttpResponse(new ReadableStream<Uint8Array>({ start: controller => onConnect(controller) }), {
          headers: { 'Content-Type': 'text/event-stream' },
        }),
    ),
    async emit(event: AgentControllerEvent) {
      const controller = await connected;
      controller.enqueue(encoder.encode(`data: ${JSON.stringify(event)}\n\n`));
    },
  };
}

export function modelFallbackEvent(from: string, to: string): AgentControllerEvent {
  return {
    type: 'message_start',
    message: {
      id: 'fallback-message',
      role: 'assistant',
      createdAt: new Date(),
      content: {
        format: 2,
        parts: [
          {
            type: 'data-mastracode-model-fallback',
            data: {
              from: { entryId: from, label: from },
              to: { entryId: to, label: to },
              reason: 'pool-exhausted',
              at: Date.now(),
            },
          },
        ],
      },
    },
  };
}
