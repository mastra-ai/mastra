import { createServer, type IncomingHttpHeaders, type ServerResponse } from 'node:http';
import { EventEmitter, once } from 'node:events';
import { Resend } from 'resend';
import { ResendApprovalAdapter } from '../../src/mastra/approvals/resend.ts';

export interface ProviderRequest {
  body: string;
  headers: IncomingHttpHeaders;
}
export type ProviderReply = { status: number; name: string; message?: string } | 'reset' | 'hold';

/** Real socket fixture retains provider idempotency even when the caller loses the response. */
export async function notificationProvider() {
  const requests: ProviderRequest[] = [];
  const accepted = new Map<string, { body: string; id: string }>();
  const replies: ProviderReply[] = [];
  const held: Array<() => void> = [];
  const handoff = new EventEmitter();
  let logicalSends = 0;
  const accept = (response: ServerResponse, key: string, body: string) => {
    const previous = accepted.get(key);
    if (previous && previous.body !== body) {
      response.writeHead(409, { 'Content-Type': 'application/json' });
      response.end(JSON.stringify({ name: 'invalid_idempotent_request', statusCode: 409, message: 'Changed body' }));
      return;
    }
    const delivery = previous ?? { body, id: `email-fixture-${++logicalSends}` };
    accepted.set(key, delivery);
    response.writeHead(200, { 'Content-Type': 'application/json' });
    response.end(JSON.stringify({ id: delivery.id }));
  };
  const server = createServer(async (request, response) => {
    let body = '';
    for await (const chunk of request) body += chunk;
    requests.push({ body, headers: request.headers });
    const key = String(request.headers['idempotency-key']);
    const reply = replies.shift();
    if (reply === 'hold') {
      const release = () => accept(response, key, body);
      held.push(release);
      handoff.emit('held', release);
      return;
    }
    if (reply === 'reset') {
      if (!accepted.has(key)) accepted.set(key, { body, id: `email-fixture-${++logicalSends}` });
      request.socket.destroy();
      return;
    }
    if (reply) {
      response.writeHead(reply.status, { 'Content-Type': 'application/json' });
      response.end(
        JSON.stringify({
          name: reply.name,
          statusCode: reply.status,
          message: reply.message ?? 'Synthetic provider failure',
        }),
      );
      return;
    }
    accept(response, key, body);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Expected loopback listener');
  const baseUrl = `http://127.0.0.1:${address.port}`;
  return {
    requests,
    baseUrl,
    replies,
    held,
    waitForHold: async () => (await once(handoff, 'held'))[0] as () => void,
    logicalSends: () => logicalSends,
    adapter: (apiKey = 're_synthetic_fixture_key') =>
      new ResendApprovalAdapter({ apiKey, createClient: key => new Resend(key, { baseUrl }) }),
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.closeAllConnections();
        server.close(error => (error ? reject(error) : resolve()));
      }),
  };
}
