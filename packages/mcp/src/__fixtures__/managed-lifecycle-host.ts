import { fileURLToPath } from 'node:url';
import { MCPClient } from '../client/configuration.js';

// Simulates a Mastra-managed host (like the deployer) where the MCP client
// lifecycle is delegated through toMCPServerProxies(). The host owns SIGTERM
// handling and runs async teardown (modelling an HTTP drain and core shutdown).
//
// Before the fix, the MCP process hooks would call process.exit(143) during
// their own async teardown, killing the host before its cleanup could finish.
// After the fix, toMCPServerProxies() disables process hooks, so the host's
// signal handler runs to completion and the process exits cleanly with code 0.

const [, , signal = 'SIGTERM'] = process.argv;

const server = {
  command: process.execPath,
  args: ['--import', 'tsx', fileURLToPath(new URL('./noisy-server.ts', import.meta.url))],
  stderr: 'pipe',
} satisfies import('../client/types.js').MastraMCPServerDefinition;

const mcp = new MCPClient({
  servers: { first: server, second: server },
});

// This is the key API: toMCPServerProxies() delegates lifecycle to Mastra.
const proxies = mcp.toMCPServerProxies();

const countedEvents = ['beforeExit', 'SIGINT', 'SIGTERM', 'SIGHUP', 'exit', 'message'] as const;
const listenerCounts = () => Object.fromEntries(countedEvents.map(event => [event, process.listenerCount(event)]));
const report = (stage: string) => console.log(`host: counts ${stage} ${JSON.stringify(listenerCounts())}`);

// The host's own shutdown handler, modelling the deployer's drain + core shutdown.
process.once(signal, async () => {
  console.log('host: starting cleanup');
  // Model an HTTP drain that takes some time.
  await new Promise(resolve => setTimeout(resolve, 500));
  // Model Mastra.shutdown() closing MCP servers (which calls proxy.close()).
  for (const proxy of Object.values(proxies)) {
    await proxy.close();
  }
  console.log('host: cleanup finished');
  process.exit(0);
});

report('before');

// Connect the MCP servers (triggers lazy connection via tool listing).
const { errors } = await mcp.listToolsWithErrors();
if (Object.keys(errors).length) throw new Error(JSON.stringify(errors));
report('connected');

console.log('host: READY');
setInterval(() => {}, 1000);
