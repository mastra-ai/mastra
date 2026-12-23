import { fileURLToPath } from 'node:url';
import { MCPClient } from '../client/configuration.js';

// A real host with two stdio connections and its own asynchronous shutdown (#27478, #29547).
//
// It prints how many process listeners are installed for every event the client takes over, at
// three points: before it connects, once connected, and after an optional disconnect. The counts
// are how the test tells whether the client installed and released its listeners, without
// hardcoding global zeroes — the host's own one-shot signal handler is part of the baseline.
const [, , hooks, disconnectFirst, signal = 'SIGTERM'] = process.argv;

const countedEvents = ['beforeExit', 'SIGINT', 'SIGTERM', 'SIGHUP', 'exit', 'message'] as const;
const listenerCounts = () => Object.fromEntries(countedEvents.map(event => [event, process.listenerCount(event)]));
const report = (stage: string) => console.log(`host: counts ${stage} ${JSON.stringify(listenerCounts())}`);

const server = {
  command: process.execPath,
  args: ['--import', 'tsx', fileURLToPath(new URL('./noisy-server.ts', import.meta.url))],
  stderr: 'pipe',
} satisfies import('../client/types.js').MastraMCPServerDefinition;
const mcp = new MCPClient({
  servers: { first: server, second: server },
  ...(hooks === 'default' ? {} : { registerProcessHooks: hooks === 'true' }),
});

process.once(signal, async () => {
  console.log('host: starting cleanup');
  await mcp.disconnect();
  // Models awaited host work (for example, draining requests) after MCP teardown.
  await new Promise(resolve => setTimeout(resolve, 500));
  console.log('host: cleanup finished');
  process.exit(0);
});

report('before');

const { errors } = await mcp.listToolsWithErrors();
if (Object.keys(errors).length) throw new Error(JSON.stringify(errors));
report('connected');

if (disconnectFirst === 'true') {
  await mcp.disconnect();
  report('disconnected');
}
console.log('host: READY');
setInterval(() => {}, 1000);
