import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import type { ProposalGenerationInput, ProposalProvider } from '../../src/mastra/workflows/proposals.ts';

export const PROPOSAL_FIXTURE_TIMEOUT_MS = 8_000;

export function proposalContent({ profile, request }: ProposalGenerationInput) {
  return {
    title: profile === 'deployment' ? 'Review the deployment plan' : 'Review the publishing draft',
    description: 'Synthetic proposal for ' + request,
    content: [
      profile === 'deployment' ? 'Deploy the reviewed build to a simulated environment.' : 'A synthetic article draft.',
      '  Preserve this indented line and <script>alert("review")</script> & quoted text.',
      '',
      'Review the complete proposed content. '.repeat(40),
      'Final line of the immutable proposal.',
    ].join('\n'),
  };
}

/** Replaces only the paid proposal boundary; workflow execution, validation and persistence remain real. */
export async function proposalProvider(
  registerCleanup: (close: () => Promise<void>) => void,
  generate: (input: ProposalGenerationInput) => unknown = proposalContent,
  timeoutMs = PROPOSAL_FIXTURE_TIMEOUT_MS,
) {
  const requests: ProposalGenerationInput[] = [];
  const server = createServer(async (request, response) => {
    request.setEncoding('utf8');
    let body = '';
    try {
      for await (const chunk of request) body += chunk;
      assert.equal(request.url, '/proposals');
      assert.equal(request.method, 'POST');
      const input = JSON.parse(body) as ProposalGenerationInput;
      requests.push(input);
      const result = JSON.stringify(await generate(input));
      response.writeHead(200, { 'Content-Type': 'application/json' });
      response.end(result);
    } catch {
      if (request.aborted || response.destroyed) return;
      response.writeHead(500).end();
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const endpoint = `http://127.0.0.1:${address.port}/proposals`;
  registerCleanup(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) => server.close(error => (error ? reject(error) : resolve())));
  });
  const adapter: ProposalProvider = {
    async generate(input) {
      const response = await fetch(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(input),
        signal: AbortSignal.timeout(timeoutMs),
      });
      assert.equal(response.status, 200);
      return response.json();
    },
  };
  return { adapter, requests, endpoint };
}
