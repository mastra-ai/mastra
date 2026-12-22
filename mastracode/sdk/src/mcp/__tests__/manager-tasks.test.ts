/**
 * Mastra Code can't answer MCP task input requests, so a tool call whose task asks for input must
 * fail rather than suspend a run that nothing resumes. Uses the real `@mastra/mcp` client against a
 * real MCP server that answers tool calls with tasks (SEP-2663).
 */
import { afterEach, describe, expect, it } from 'vitest';

import { startTasksFixtureServer } from '../../../../../packages/mcp/src/__fixtures__/tasks-server.js';
import type { TasksFixtureServer } from '../../../../../packages/mcp/src/__fixtures__/tasks-server.js';
import { createMcpManager } from '../manager.js';
import type { McpManager } from '../manager.js';

let server: TasksFixtureServer | undefined;
let manager: McpManager | undefined;

afterEach(async () => {
  await manager?.disconnect().catch(() => {});
  await server?.close();
  manager = undefined;
  server = undefined;
});

async function connectedTools() {
  server = await startTasksFixtureServer();
  manager = createMcpManager('/tmp/mastracode-mcp-tasks-test', undefined, {
    reports: { url: server.url.toString(), tasks: true },
  });
  await manager.init();
  return manager.getTools() as Record<string, { execute: (input: unknown, context: unknown) => Promise<unknown> }>;
}

describe('MCP manager with a tasks-enabled server', () => {
  it('returns the result of a tool call the server answered with a task', async () => {
    const tools = await connectedTools();

    await expect(tools['reports_report']!.execute({}, {})).resolves.toMatchObject({
      content: [{ text: 'report ready' }],
    });
    expect(server!.requests.map(request => request.method)).toContain('tasks/get');
  });

  it.each([
    ['flat agent', (suspend: () => Promise<void>) => ({ toolCallId: 'call-1', messages: [], suspend })],
    ['nested agent', (suspend: () => Promise<void>) => ({ agent: { toolCallId: 'call-1', messages: [], suspend } })],
    ['workflow', (suspend: () => Promise<void>) => ({ workflow: { suspend } })],
  ])('fails a %s tool call whose task needs input, without suspending', async (_, context) => {
    const tools = await connectedTools();
    let suspended = false;
    const suspend = async () => {
      suspended = true;
    };

    await expect(tools['reports_confirm']!.execute({}, context(suspend))).rejects.toMatchObject({
      id: 'MCP_CLIENT_TOOL_TASK_INPUT_UNHANDLED',
    });
    expect(suspended).toBe(false);
  });
});
