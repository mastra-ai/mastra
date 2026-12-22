import { AsyncLocalStorage } from 'node:async_hooks';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { toNodeHandler } from '@modelcontextprotocol/node';
import { McpServer, createMcpHandler } from '@modelcontextprotocol/server';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { InternalMastraMCPClient } from './client.js';

/**
 * Covers https://github.com/mastra-ai/mastra/issues/33778.
 *
 * Without AsyncContextFrame, every enabled AsyncLocalStorage adds work to every promise in the
 * process until it is disabled. A disconnected client must therefore disable the stores it ran.
 */
describe('MastraMCPClient - context stores after disconnect', () => {
  const httpServer = createServer(
    toNodeHandler(
      createMcpHandler(
        () => {
          const server = new McpServer({ name: 'als-server', version: '1.0.0' });
          server.registerTool('echo', { inputSchema: z.object({ text: z.string() }) }, async ({ text }) => ({
            content: [{ type: 'text', text }],
          }));
          return server.server;
        },
        { legacy: 'reject' },
      ),
    ),
  );
  let url: URL;

  beforeAll(async () => {
    await new Promise<void>(resolve => httpServer.listen(0, '127.0.0.1', resolve));
    url = new URL(`http://127.0.0.1:${(httpServer.address() as AddressInfo).port}/mcp`);
  });

  afterAll(() => new Promise<void>(resolve => httpServer.close(() => resolve())));

  function storesOf(client: InternalMastraMCPClient) {
    const fields = client as unknown as Record<string, AsyncLocalStorage<unknown>>;
    return [fields.operationContextStore, fields.connectionContextStore, fields.replyContextStore];
  }

  it('disables every store it ran once disconnected', async () => {
    const run = vi.spyOn(AsyncLocalStorage.prototype, 'run');
    const disable = vi.spyOn(AsyncLocalStorage.prototype, 'disable');
    try {
      const client = new InternalMastraMCPClient({ name: 'als', server: { url } });
      await client.connect();
      const tools = await client.tools();
      await tools.echo!.execute!({ text: 'hi' }, {} as never);

      const stores = storesOf(client);
      const ran = stores.filter(store => run.mock.contexts.includes(store));
      expect(ran.length).toBeGreaterThan(0);

      await client.disconnect();

      for (const store of stores) expect(disable.mock.contexts).toContain(store);
    } finally {
      run.mockRestore();
      disable.mockRestore();
    }
  });

  it('disables the stores when disconnect finds no transport', async () => {
    const disable = vi.spyOn(AsyncLocalStorage.prototype, 'disable');
    try {
      const client = new InternalMastraMCPClient({ name: 'als', server: { url } });
      await client.disconnect();

      for (const store of storesOf(client)) expect(disable.mock.contexts).toContain(store);
    } finally {
      disable.mockRestore();
    }
  });

  it('works again after a reconnect', async () => {
    const client = new InternalMastraMCPClient({ name: 'als', server: { url } });
    await client.connect();
    await client.disconnect();

    await client.connect();
    const tools = await client.tools();
    await expect(tools.echo!.execute!({ text: 'again' }, {} as never)).resolves.toMatchObject({
      content: [{ type: 'text', text: 'again' }],
    });
    await client.disconnect();
  });
});
