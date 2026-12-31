import { createServer } from 'node:http';
import type { ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { AgentControllerEvent } from '@mastra/client-js';

const frame = (event: AgentControllerEvent) => `data: ${JSON.stringify(event)}\n\n`;

/**
 * A session's event stream that stays open, which a fulfilled route can't: every page that opens it gets `opening`,
 * then whatever `send` adds.
 */
export async function serveSessionStream(opening: readonly AgentControllerEvent[]) {
  const readers = new Set<ServerResponse>();
  const http = createServer((_, response) => {
    response.writeHead(200, { 'content-type': 'text/event-stream', 'access-control-allow-origin': '*' });
    response.write(`: open\n\n${opening.map(frame).join('')}`);
    readers.add(response);
  });
  await new Promise<void>(resolve => http.listen(0, '127.0.0.1', resolve));
  const { port } = http.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}/`,
    send: (...events: AgentControllerEvent[]) => {
      for (const reader of readers) reader.write(events.map(frame).join(''));
    },
    close: () => {
      http.closeAllConnections();
      http.close();
    },
  };
}
