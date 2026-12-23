import assert from 'node:assert/strict';
import { createServer, type IncomingHttpHeaders, type ServerResponse } from 'node:http';
import { once } from 'node:events';
import { parseHTML } from 'linkedom';
import { Resend } from 'resend';
import { ResendApprovalAdapter } from '../../src/mastra/approvals/resend.ts';

export interface ProviderRequest {
  body: string;
  headers: IncomingHttpHeaders;
}
type ProviderErrorReply = {
  status: number;
  headers?: Record<string, string>;
} & ({ name: string; message?: string } | { plainText: string });
export type ProviderReply = ProviderErrorReply | 'reset' | 'reset-before-acceptance' | 'hold';

/** Real socket fixture retains provider idempotency even when the caller loses the response. */
export async function notificationProvider() {
  const requests: ProviderRequest[] = [];
  const accepted = new Map<string, { body: string; id: string }>();
  const replies: ProviderReply[] = [];
  const held: Array<(reply?: ProviderErrorReply) => void> = [];
  let holdResponses = true;
  let logicalSends = 0;
  const reject = (response: ServerResponse, reply: ProviderErrorReply) => {
    if ('plainText' in reply) {
      response.writeHead(reply.status, { 'Content-Type': 'text/plain', ...reply.headers });
      response.end(reply.plainText);
      return;
    }
    response.writeHead(reply.status, { 'Content-Type': 'application/json', ...reply.headers });
    response.end(
      JSON.stringify({
        name: reply.name,
        statusCode: reply.status,
        message: reply.message ?? 'Synthetic provider failure',
      }),
    );
  };
  const accept = (response: ServerResponse, key: string, body: string, reset?: 'reset' | 'reset-before-acceptance') => {
    const previous = accepted.get(key);
    if (previous && previous.body !== body) {
      reject(response, { status: 409, name: 'invalid_idempotent_request', message: 'Changed body' });
      return;
    }
    if (reset === 'reset-before-acceptance') {
      response.destroy();
      return;
    }
    const delivery = previous ?? { body, id: `email-fixture-${++logicalSends}` };
    accepted.set(key, delivery);
    if (reset === 'reset') {
      response.destroy();
      return;
    }
    response.writeHead(200, { 'Content-Type': 'application/json' });
    response.end(JSON.stringify({ id: delivery.id }));
  };
  const server = createServer(async (request, response) => {
    request.setEncoding('utf8');
    let body = '';
    try {
      for await (const chunk of request) body += chunk;
    } catch {
      if (!request.aborted && !response.destroyed) response.writeHead(400).end();
      return;
    }
    requests.push({ body, headers: request.headers });
    const key = request.headers['idempotency-key'];
    if (typeof key !== 'string' || !key) {
      reject(response, { status: 400, name: 'invalid_idempotency_key', message: 'Approval requests require a key' });
      return;
    }
    const reply = replies.shift();
    if (reply === 'hold') {
      if (!holdResponses) {
        accept(response, key, body);
        return;
      }
      const release = (result?: ProviderErrorReply) => {
        const index = held.indexOf(release);
        if (index === -1) return;
        held.splice(index, 1);
        if (result) reject(response, result);
        else accept(response, key, body);
      };
      held.push(release);
      return;
    }
    if (typeof reply === 'object') reject(response, reply);
    else accept(response, key, body, reply);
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
    get held(): Readonly<typeof held> {
      return held;
    },
    /** Releases current holds and lets later requests respond during teardown. */
    releaseHeldResponses: () => {
      holdResponses = false;
      for (const release of [...held]) release();
    },
    logicalSends: () => logicalSends,
    deliveredLinks(approvalId: string, providerKey: string | null, origin: string) {
      const delivery = providerKey && accepted.get(providerKey);
      assert.ok(delivery, 'Reviewer did not receive the synthetic approval email');
      const { html } = JSON.parse(delivery.body) as { html: string };
      const { document } = parseHTML(html);
      const hrefs = [...document.querySelectorAll('a[href]')].map(anchor => anchor.getAttribute('href')!);
      const approve = hrefs.find(href => new URL(href).pathname === `/approvals/${approvalId}/approve`);
      const decline = hrefs.find(href => new URL(href).pathname === `/approvals/${approvalId}/decline`);
      assert.ok(approve && decline, 'Delivered email omitted an approval action');
      assert.equal(new URL(approve).origin, origin, 'Delivered approve link has an unexpected origin');
      assert.equal(new URL(decline).origin, origin, 'Delivered decline link has an unexpected origin');
      return { approve, decline };
    },
    adapter: (apiKey = 're_synthetic_fixture_key') =>
      new ResendApprovalAdapter({ apiKey, createClient: key => new Resend(key, { baseUrl }) }),
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.closeAllConnections();
        server.close(error => (error ? reject(error) : resolve()));
      }),
  };
}
