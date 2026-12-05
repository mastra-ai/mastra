import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createNodeServer } from '@mastra/deployer/server';
import { mastra } from '../../src/mastra/index.ts';
import { createSupportWorkflowContext } from '../../src/mastra/workflows/support-workflow.ts';

let suspendedRunId: string | undefined;
if (process.argv.includes('--seed-suspended-run')) {
  const workflow = mastra.getWorkflow('supportWorkflow');
  const run = await workflow.createRun({ resourceId: 'alice' });
  const result = await run.start({
    inputData: { message: 'Help me troubleshoot a failed sync.', pauseBeforeResponse: true },
    requestContext: createSupportWorkflowContext({ userId: 'alice', organizationId: 'acme' }),
  });
  assert.equal(result.status, 'suspended');
  suspendedRunId = run.runId;
}

const serverConfig = mastra.getServer();
assert.ok(serverConfig);
serverConfig.port = 0;
const server = await createNodeServer(mastra, { isDev: process.env.MASTRA_DEV === 'true', tools: {} });
if (!server.listening) await once(server, 'listening');
const address = server.address();
assert.ok(address && typeof address !== 'string');
process.send?.({ type: 'support-server-ready', port: address.port, suspendedRunId });
