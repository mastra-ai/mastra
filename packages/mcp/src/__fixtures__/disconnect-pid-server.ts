import { appendFileSync } from 'node:fs';
import { McpServer } from '@modelcontextprotocol/server';
import { serveStdio } from '@modelcontextprotocol/server/stdio';

appendFileSync(process.argv[2]!, `${process.pid}\n`);

const server = new McpServer({ name: 'disconnect-pid', version: '1.0.0' });
server.registerTool(
  'pid',
  { description: 'Reports the server PID', annotations: { readOnlyHint: true } },
  async () => ({
    content: [{ type: 'text', text: String(process.pid) }],
  }),
);
serveStdio(() => server.server, { legacy: 'reject' });

// Keep the process alive on stdin EOF so the test verifies transport teardown, not exit on EOF.
setInterval(() => {}, 60_000);
