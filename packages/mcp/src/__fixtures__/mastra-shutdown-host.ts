import { fileURLToPath } from 'node:url';
import { Mastra } from '@mastra/core/mastra';
import { MCPClient } from '../client/configuration.js';

// Real Mastra.shutdown() regression: exercises the actual owner path where
// Mastra.shutdown() closes registered MCP servers (proxies), which
// disconnects the underlying MCP transports. No manual proxy.close() loop.

const [, , signal = 'SIGTERM'] = process.argv;

const server = {
  command: process.execPath,
  args: ['--import', 'tsx', fileURLToPath(new URL('./noisy-server.ts', import.meta.url))],
  stderr: 'pipe',
} satisfies import('../client/types.js').MastraMCPServerDefinition;

const mcp = new MCPClient({
  servers: { first: server, second: server },
});

const mastra = new Mastra({
  mcpServers: {
    ...mcp.toMCPServerProxies(),
  },
});

const countedEvents = ['beforeExit', 'SIGINT', 'SIGTERM', 'SIGHUP', 'exit', 'message'] as const;
const listenerCounts = () => Object.fromEntries(countedEvents.map(event => [event, process.listenerCount(event)]));
const report = (stage: string) => console.log(`host: counts ${stage} ${JSON.stringify(listenerCounts())}`);

report('before');

// Connect MCP servers.
const { errors } = await mcp.listToolsWithErrors();
if (Object.keys(errors).length) throw new Error(JSON.stringify(errors));
report('connected');

// The host's own shutdown handler models the deployer: drain then Mastra.shutdown().
process.once(signal, async () => {
  console.log('host: starting cleanup');
  // Model HTTP drain.
  await new Promise(resolve => setTimeout(resolve, 500));
  // Real Mastra.shutdown() — this is the owner path that closes MCP servers.
  await mastra.shutdown();
  console.log('host: cleanup finished');
  process.exit(0);
});

console.log('host: READY');
setInterval(() => {}, 1000);
