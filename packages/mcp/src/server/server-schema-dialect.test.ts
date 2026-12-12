import { createTool } from '@mastra/core/tools';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { InternalMastraMCPClient } from '../client/client';
import { connectClient, serveHTTP } from './__tests__/harness.mock';
import type { ServedHTTP } from './__tests__/harness.mock';
import { MCPServer } from './server';

vi.setConfig({ testTimeout: 20_000, hookTimeout: 20_000 });

const JSON_SCHEMA_2020_12 = 'https://json-schema.org/draft/2020-12/schema';

function serverWith(omitToolSchemaDialect?: boolean) {
  return new MCPServer({
    name: 'DialectServer',
    version: '1.0.0',
    omitToolSchemaDialect,
    tools: {
      add: createTool({
        id: 'add',
        description: 'Adds two numbers',
        inputSchema: z.object({ a: z.number(), b: z.number() }),
        outputSchema: z.object({ sum: z.number() }),
        execute: async ({ a, b }) => ({ sum: a + b }),
      }),
    },
  });
}

describe('MCPServer tool schema dialect', () => {
  let declared: ServedHTTP;
  let omitted: ServedHTTP;

  beforeAll(async () => {
    declared = await serveHTTP(serverWith());
    omitted = await serveHTTP(serverWith(true));
  });

  afterAll(async () => {
    await declared.close();
    await omitted.close();
  });

  it('declares $schema on advertised tool schemas by default', async () => {
    const client = await connectClient(declared.url);
    try {
      const add = (await client.listTools()).tools.find(t => t.name === 'add')!;
      expect(add.inputSchema.$schema).toBe(JSON_SCHEMA_2020_12);
      expect(add.outputSchema?.$schema).toBe(JSON_SCHEMA_2020_12);
    } finally {
      await client.close();
    }
  });

  it('leaves $schema off advertised tool schemas with omitToolSchemaDialect', async () => {
    const client = await connectClient(omitted.url);
    try {
      const add = (await client.listTools()).tools.find(t => t.name === 'add')!;
      expect(add.inputSchema).not.toHaveProperty('$schema');
      expect(add.outputSchema).not.toHaveProperty('$schema');
      expect(add.inputSchema).toMatchObject({
        type: 'object',
        properties: { a: { type: 'number' }, b: { type: 'number' } },
      });
      expect(add.outputSchema).toMatchObject({ type: 'object', properties: { sum: { type: 'number' } } });
    } finally {
      await client.close();
    }
  });

  it('lets MCPClient call tools advertised without $schema', async () => {
    const client = new InternalMastraMCPClient({ name: 'dialect-client', server: { url: omitted.url } });
    try {
      await client.connect();
      const tools = await client.tools();
      const result = await tools.add!.execute!({ a: 2, b: 3 }, {} as any);
      expect(result).toMatchObject({ sum: 5 });
    } finally {
      await client.disconnect();
    }
  });
});
