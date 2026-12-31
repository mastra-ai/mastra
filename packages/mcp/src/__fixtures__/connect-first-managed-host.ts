import { fileURLToPath } from 'node:url';
import { MCPClient } from '../client/configuration.js';

// Regression: the caller connects (listTools) BEFORE creating proxies.
// Before the fix, the already-connected InternalMastraMCPClients retained
// their process hooks and would still call process.exit(143) on SIGTERM,
// preempting the host's async shutdown.

const [, , signal = 'SIGTERM'] = process.argv;

const server = {
  command: process.execPath,
  args: ['--import', 'tsx', fileURLToPath(new URL('./noisy-server.ts', import.meta.url))],
  stderr: 'pipe',
} satisfies import('../client/types.js').MastraMCPServerDefinition;

const mcp = new MCPClient({
  servers: { first: server, second: server },
});

const countedEvents = ['beforeExit', 'SIGINT', 'SIGTERM', 'SIGHUP', 'exit', 'message'] as const;
const listenerCounts = () => Object.fromEntries(countedEvents.map(event => [event, process.listenerCount(event)]));
const report = (stage: string) => console.log(`host: counts ${stage} ${JSON.stringify(listenerCounts())}`);

report('before');

// Connect first — this installs process hooks with the default registerProcessHooks: true.
const { errors } = await mcp.listToolsWithErrors();
if (Object.keys(errors).length) throw new Error(JSON.stringify(errors));
report('connected');

// NOW create proxies — this must release the already-installed hooks.
const proxies = mcp.toMCPServerProxies();
report('after-proxies');

// The host's own shutdown handler, modelling the deployer's drain + core shutdown.
process.once(signal, async () => {
  console.log('host: starting cleanup');
  await new Promise(resolve => setTimeout(resolve, 500));
  for (const proxy of Object.values(proxies)) {
    await proxy.close();
  }
  console.log('host: cleanup finished');
  process.exit(0);
});

console.log('host: READY');
setInterval(() => {}, 1000);
