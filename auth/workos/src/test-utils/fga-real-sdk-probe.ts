import { createServer } from 'node:http';

import { MastraFGAWorkos } from '../fga-provider';

const scenario = process.argv[2];
let requestCount = 0;

const server = createServer((_request, response) => {
  requestCount += 1;

  if (scenario === 'timeout') {
    return;
  }

  response.writeHead(500, { 'Content-Type': 'application/json' });
  response.end(JSON.stringify({ message: 'retryable failure' }));
});

await new Promise<void>((resolve, reject) => {
  server.once('error', reject);
  server.listen(0, '127.0.0.1', resolve);
});

const address = server.address();
if (!address || typeof address === 'string') {
  throw new Error('Expected the local WorkOS fixture to listen on a TCP port');
}

const fga = new MastraFGAWorkos({
  apiKey: 'sk_test_123',
  clientId: 'client_test_123',
  clientOptions: {
    apiHostname: '127.0.0.1',
    https: false,
    port: address.port,
    maxRetries: 0,
    timeout: scenario === 'timeout' ? 50 : 1_000,
  },
});

let error: unknown;
const startedAt = Date.now();
try {
  await fga.check(
    { id: 'user-1', workosId: 'user-1', organizationMembershipId: 'om-123' },
    {
      resource: { type: 'agent', id: 'agent-1' },
      permission: 'agents:execute',
    },
  );
} catch (caught) {
  error = caught;
} finally {
  server.closeAllConnections();
  await new Promise<void>((resolve, reject) => {
    server.close(closeError => (closeError ? reject(closeError) : resolve()));
  });
}

process.stdout.write(
  JSON.stringify({
    requestCount,
    elapsedMs: Date.now() - startedAt,
    errorMessage: error instanceof Error ? error.message : String(error),
  }),
);
