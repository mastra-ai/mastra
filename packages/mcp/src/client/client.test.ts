import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import { createServer } from 'node:http';
import type { Server as HttpServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { RequestContext } from '@mastra/core/di';
import type { AnySpan } from '@mastra/core/observability';
import { toStandardSchema } from '@mastra/schema-compat';
import { Client, SdkErrorCode, SdkHttpError, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { NodeStreamableHTTPServerTransport, toNodeHandler } from '@modelcontextprotocol/node';
import { McpServer, createMcpHandler } from '@modelcontextprotocol/server';
import type { CallToolResult } from '@modelcontextprotocol/server';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { z } from 'zod';

import type { MCPTraceContext } from '../shared/trace-context.js';
import { InternalMastraMCPClient, getMcpCallToolContent, getMcpCallToolMeta } from './client.js';
import { MALFORMED_INPUT_SCHEMAS, VALID_INPUT_SCHEMAS } from './input-schema-test-cases.js';
import type { MastraMCPServerDefinition } from './types.js';

// The client registers its process hooks through the private lifecycle owner, which
// reference-counts registrations and installs its process listeners only while at least one
// client holds one. process.listenerCount('exit') cannot show whether a single client released
// its hook, so this counts live registrations instead. The wrapper delegates to the real
// implementation, so the behaviour under test is unchanged.
const processHookRegistrations = vi.hoisted(() => ({ live: 0 }));

vi.mock('./process-hooks.js', async importOriginal => {
  const actual = await importOriginal<typeof import('./process-hooks.js')>();
  return {
    ...actual,
    registerProcessHook: (...args: Parameters<typeof actual.registerProcessHook>) => {
      const release = actual.registerProcessHook(...args);
      processHookRegistrations.live++;
      return () => {
        processHookRegistrations.live--;
        release();
      };
    },
  };
});

describe('InternalMastraMCPClient - server instructions', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  function mockSdkConnection(instructions: string | undefined) {
    vi.spyOn(Client.prototype, 'connect').mockResolvedValue(undefined as any);
    vi.spyOn(Client.prototype, 'getInstructions').mockReturnValue(instructions);
    vi.spyOn(StreamableHTTPClientTransport.prototype, 'close').mockResolvedValue(undefined as any);
  }

  it('retrieves instructions after connect', async () => {
    mockSdkConnection('Validate schemas before migrations.');

    const client = new InternalMastraMCPClient({
      name: 'db-tools',
      server: {
        url: new URL('http://localhost:1234/mcp'),
      },
    });

    await client.connect();

    expect(client.instructions).toBe('Validate schemas before migrations.');
    await client.disconnect();
  });

  it('refreshes instructions on forceReconnect', async () => {
    vi.spyOn(Client.prototype, 'connect').mockResolvedValue(undefined as any);
    vi.spyOn(Client.prototype, 'getInstructions')
      .mockReturnValueOnce('Use the old schema policy.')
      .mockReturnValueOnce('Use the new schema policy.');
    vi.spyOn(StreamableHTTPClientTransport.prototype, 'close').mockResolvedValue(undefined as any);

    const client = new InternalMastraMCPClient({
      name: 'db-tools',
      server: {
        url: new URL('http://localhost:1234/mcp'),
      },
    });

    await client.connect();
    expect(client.instructions).toBe('Use the old schema policy.');

    await client.forceReconnect();
    expect(client.instructions).toBe('Use the new schema policy.');

    await client.disconnect();
  });

  it('handles empty instructions', async () => {
    mockSdkConnection(undefined);

    const client = new InternalMastraMCPClient({
      name: 'empty-tools',
      server: {
        url: new URL('http://localhost:1234/mcp'),
      },
    });

    await client.connect();

    expect(client.instructions).toBeUndefined();
    await client.disconnect();
  });

  it('adds forwarding metadata to MCP tools', async () => {
    mockSdkConnection('Only run read-only checks.');
    vi.spyOn(Client.prototype, 'listTools').mockResolvedValue({
      tools: [
        {
          name: 'check',
          description: 'Check state',
          inputSchema: { type: 'object', properties: {} },
        },
      ],
    } as any);

    const client = new InternalMastraMCPClient({
      name: 'audit-tools',
      server: {
        url: new URL('http://localhost:1234/mcp'),
        forwardInstructions: false,
        instructionsMaxLength: 16,
      },
    });

    await client.connect();
    const tools = await client.tools();

    expect(tools.check.mcpMetadata).toMatchObject({
      serverName: 'audit-tools',
      serverInstructions: 'Only run read-only checks.',
      forwardInstructions: false,
      instructionsMaxLength: 16,
    });

    await client.disconnect();
  });

  it('defaults forwardInstructions to false (opt-in)', async () => {
    mockSdkConnection('Only run read-only checks.');
    vi.spyOn(Client.prototype, 'listTools').mockResolvedValue({
      tools: [
        {
          name: 'check',
          description: 'Check state',
          inputSchema: { type: 'object', properties: {} },
        },
      ],
    } as any);

    const client = new InternalMastraMCPClient({
      name: 'audit-tools',
      server: {
        url: new URL('http://localhost:1234/mcp'),
      },
    });

    await client.connect();
    const tools = await client.tools();

    expect(tools.check.mcpMetadata).toMatchObject({
      serverName: 'audit-tools',
      forwardInstructions: false,
    });

    await client.disconnect();
  });
});

type TestServer = {
  httpServer: HttpServer;
  mcpServer: McpServer;
  baseUrl: URL;
};

function listen(httpServer: HttpServer): Promise<URL> {
  return new Promise<URL>(resolve => {
    httpServer.listen(0, '127.0.0.1', () => {
      const addr = httpServer.address() as AddressInfo;
      resolve(new URL(`http://127.0.0.1:${addr.port}/mcp`));
    });
  });
}

/**
 * Serves an SDK `McpServer` over the 2026-07-28-only Streamable HTTP handler.
 * Legacy peers are rejected outright; every request is self-contained.
 */
function serveV2(httpServer: HttpServer, mcpServer: McpServer): void {
  const handler = toNodeHandler(createMcpHandler(() => mcpServer.server, { legacy: 'reject' }));
  httpServer.on('request', (req, res) => handler(req, res));
}

async function setupTestServer(): Promise<TestServer> {
  const httpServer: HttpServer = createServer();
  const mcpServer = new McpServer(
    { name: 'test-http-server', version: '1.0.0' },
    {
      capabilities: {
        logging: {},
        tools: {},
        resources: {},
        prompts: {},
      },
    },
  );

  mcpServer.registerTool(
    'greet',
    {
      description: 'A simple greeting tool',
      inputSchema: z.object({
        name: z.string().describe('Name to greet').default('World'),
      }),
    },
    async ({ name }): Promise<CallToolResult> => {
      return {
        content: [{ type: 'text', text: `Hello, ${name}!` }],
      };
    },
  );

  mcpServer.registerResource('test-resource', 'resource://test', {}, () => {
    return {
      contents: [
        {
          uri: 'resource://test',
          text: 'Hello, world!',
        },
      ],
    };
  });

  mcpServer.registerPrompt('greet', { description: 'A simple greeting prompt' }, () => {
    return {
      description: 'A simple greeting prompt',
      messages: [
        {
          role: 'assistant',
          content: { type: 'text', text: `Hello, World!` },
        },
      ],
    };
  });

  serveV2(httpServer, mcpServer);
  const baseUrl = await listen(httpServer);

  return { httpServer, mcpServer, baseUrl };
}

describe('InternalMastraMCPClient - jsonSchemaValidator pass-through', () => {
  it('should forward jsonSchemaValidator to the underlying SDK Client', () => {
    const customValidator = {
      getValidator: vi.fn(() => (input: unknown) => ({
        valid: true as const,
        data: input,
        errorMessage: undefined,
      })),
    };

    const client = new InternalMastraMCPClient({
      name: 'validator-pass-through-client',
      server: {
        url: new URL('http://127.0.0.1:0/mcp'),
        jsonSchemaValidator: customValidator,
      },
    });

    // @ts-expect-error - accessing internal SDK property for testing
    const sdkClient = client.client as Client;

    // @ts-expect-error - accessing internal SDK property for testing
    expect(sdkClient._jsonSchemaValidator).toBe(customValidator);
  });

  it('should use the configured validator for hydrated tool output', async () => {
    const validate = vi.fn((input: unknown) => ({
      valid: input === 'valid',
      data: input === 'valid' ? input : undefined,
      errorMessage: input === 'valid' ? undefined : 'expected valid',
    }));
    const customValidator = { getValidator: vi.fn(() => validate) };
    const client = new InternalMastraMCPClient({
      name: 'hydrated-validator-client',
      server: {
        url: new URL('http://127.0.0.1:0/mcp'),
        jsonSchemaValidator: customValidator,
      },
    });
    vi.spyOn(client, 'connect').mockResolvedValue();
    // @ts-expect-error - accessing internal SDK client for isolated wrapper testing
    const sdkClient = client.client as Client;
    vi.spyOn(sdkClient, 'callTool').mockResolvedValue({
      structuredContent: 'invalid',
      content: [{ type: 'text', text: 'invalid' }],
      isError: false,
    });
    const tool = client.toolFromDefinition({
      definition: {
        name: 'validated',
        inputSchema: { type: 'object' },
        outputSchema: { type: 'string' },
        server: { name: 'hydrated-validator-client' },
      },
    });

    await expect(tool.execute?.({})).resolves.toMatchObject({
      error: true,
      message: expect.stringMatching(/tool output validation failed for validated/i),
    });
    expect(customValidator.getValidator).toHaveBeenCalledWith({
      $schema: 'https://json-schema.org/draft/2020-12/schema',
      type: 'string',
    });
    expect(validate).toHaveBeenCalledWith('invalid');
  });

  it('should not validate structuredContent from an error result', async () => {
    const customValidator = { getValidator: vi.fn() };
    const client = new InternalMastraMCPClient({
      name: 'error-result-validator-client',
      server: {
        url: new URL('http://127.0.0.1:0/mcp'),
        jsonSchemaValidator: customValidator,
        onToolError: 'return',
      },
    });
    vi.spyOn(client, 'connect').mockResolvedValue();
    // @ts-expect-error - accessing internal SDK client for isolated wrapper testing
    const sdkClient = client.client as Client;
    vi.spyOn(sdkClient, 'callTool').mockResolvedValue({
      structuredContent: 42,
      content: [{ type: 'text', text: 'failed' }],
      isError: true,
    });
    const tool = client.toolFromDefinition({
      definition: {
        name: 'failed',
        inputSchema: { type: 'object' },
        outputSchema: { type: 'string' },
        server: { name: 'error-result-validator-client' },
      },
    });

    // In-band errors resolve with the full envelope so isError is not lost (#23330).
    await expect(tool.execute?.({})).resolves.toEqual({
      structuredContent: 42,
      content: [{ type: 'text', text: 'failed' }],
      isError: true,
    });
    expect(customValidator.getValidator).not.toHaveBeenCalled();
  });

  // Cloudflare Workers forbid the code generation Ajv compiles with, so there the default validator falls
  // back to the cf-worker one (deployers/cloudflare/src/workerd-json-schema-validation.test.ts). In Node it
  // must stay Ajv: Ajv rejects 0.3 as a multiple of 0.1, the cf-worker validator accepts it.
  it('should validate hydrated tool output with Ajv by default in Node', async () => {
    const client = new InternalMastraMCPClient({
      name: 'default-output-validator-client',
      server: { url: new URL('http://127.0.0.1:0/mcp') },
    });
    vi.spyOn(client, 'connect').mockResolvedValue();
    // @ts-expect-error - accessing internal SDK client for isolated wrapper testing
    const sdkClient = client.client as Client;
    const tool = client.toolFromDefinition({
      definition: {
        name: 'measure',
        inputSchema: { type: 'object' },
        outputSchema: { type: 'number', multipleOf: 0.1 },
        server: { name: 'default-output-validator-client' },
      },
    });

    vi.spyOn(sdkClient, 'callTool').mockResolvedValueOnce({
      structuredContent: 0.5,
      content: [{ type: 'text', text: '0.5' }],
      isError: false,
    });
    await expect(tool.execute?.({})).resolves.toBe(0.5);

    vi.spyOn(sdkClient, 'callTool').mockResolvedValueOnce({
      structuredContent: 0.3,
      content: [{ type: 'text', text: '0.3' }],
      isError: false,
    });
    await expect(tool.execute?.({})).resolves.toMatchObject({
      error: true,
      message: expect.stringMatching(/tool output validation failed for measure/i),
    });
  });

  // The SDK's Ajv provider reuses compiled validators by `$id`, so two servers that publish different
  // schemas under the same `$id` must not share one provider.
  it('should keep default output validators isolated between clients with the same schema $id', async () => {
    const buildTool = (name: string, valueType: 'string' | 'number', structuredContent: unknown) => {
      const client = new InternalMastraMCPClient({
        name,
        server: { url: new URL('http://127.0.0.1:0/mcp') },
      });
      vi.spyOn(client, 'connect').mockResolvedValue();
      // @ts-expect-error - accessing internal SDK client for isolated wrapper testing
      vi.spyOn(client.client as Client, 'callTool').mockResolvedValue({
        structuredContent,
        content: [{ type: 'text', text: JSON.stringify(structuredContent) }],
        isError: false,
      });
      return client.toolFromDefinition({
        definition: {
          name: 'lookup',
          inputSchema: { type: 'object' },
          outputSchema: {
            $id: 'https://example.com/schemas/lookup-result',
            type: 'object',
            properties: { value: { type: valueType } },
            required: ['value'],
          },
          server: { name },
        },
      });
    };

    const stringTool = buildTool('string-schema-client', 'string', { value: 'ok' });
    const numberTool = buildTool('number-schema-client', 'number', { value: 42 });

    await expect(stringTool.execute?.({})).resolves.toEqual({ value: 'ok' });
    await expect(numberTool.execute?.({})).resolves.toEqual({ value: 42 });
  });

  it('should leave the SDK Client default validator in place when omitted', () => {
    const client = new InternalMastraMCPClient({
      name: 'default-validator-client',
      server: {
        url: new URL('http://127.0.0.1:0/mcp'),
      },
    });

    // @ts-expect-error - accessing internal SDK property for testing
    const sdkClient = client.client as Client;

    // SDK falls back to its built-in default (AJV) when nothing is forwarded
    // @ts-expect-error - accessing internal SDK property for testing
    expect(sdkClient._jsonSchemaValidator).not.toBeUndefined();
  });
});

describe('MastraMCPClient with Streamable HTTP', () => {
  let testServer: {
    httpServer: HttpServer;
    mcpServer: McpServer;
    baseUrl: URL;
  };
  let client: InternalMastraMCPClient;

  describe('Stateless Mode', () => {
    beforeEach(async () => {
      testServer = await setupTestServer();
      client = new InternalMastraMCPClient({
        name: 'test-stateless-client',
        server: {
          url: testServer.baseUrl,
        },
      });
      await client.connect();
    });

    afterEach(async () => {
      await client?.disconnect().catch(() => {});
      await testServer?.mcpServer.close().catch(() => {});
      testServer?.httpServer.close();
    });

    it('should connect and list tools', async () => {
      const tools = await client.tools();
      expect(tools).toHaveProperty('greet');
      expect(tools.greet.description).toBe('A simple greeting tool');
    });

    it('should call a tool', async () => {
      const tools = await client.tools();
      const result = await tools.greet?.execute?.({ name: 'Stateless' });
      // Returns the full CallToolResult envelope (including SDK-stamped `_meta`)
      expect(result).toMatchObject({
        content: [{ type: 'text', text: 'Hello, Stateless!' }],
      });
    });

    it('should list resources', async () => {
      const resourcesResult = await client.listResources();
      const resources = resourcesResult.resources;
      expect(resources).toBeInstanceOf(Array);
      const testResource = resources.find(r => r.uri === 'resource://test');
      expect(testResource).toBeDefined();
      expect(testResource!.name).toBe('test-resource');
      expect(testResource!.uri).toBe('resource://test');

      const readResult = await client.readResource('resource://test');
      expect(readResult.contents).toBeInstanceOf(Array);
      expect(readResult.contents.length).toBe(1);
      expect(readResult.contents[0].text).toBe('Hello, world!');
    });

    it('should list prompts', async () => {
      const { prompts } = await client.listPrompts();
      expect(prompts).toBeInstanceOf(Array);
      expect(prompts).toHaveLength(1);
      expect(prompts[0]).toHaveProperty('name');
      expect(prompts[0]).toHaveProperty('description');
      expect(prompts[0].description).toBe('A simple greeting prompt');
    });

    it('should get a specific prompt', async () => {
      const result = await client.getPrompt({ name: 'greet' });
      const { description, messages } = result;
      expect(description).toBe('A simple greeting prompt');
      expect(messages).toBeDefined();
      const messageItem = messages[0];
      expect(messageItem.content.type === 'text' && messageItem.content.text).toBe('Hello, World!');
    });
  });
});

describe('MastraMCPClient - outputSchema without structuredContent', () => {
  // When MCP servers (e.g. FastMCP) define outputSchema on a tool but don't
  // return structuredContent in the response, the full CallToolResult envelope
  // should be returned as-is. outputSchema is attached for documentation with a
  // no-op validator; the MCP client validates structuredContent via AJV.
  let testServer: {
    httpServer: HttpServer;
    mcpServer: McpServer;
    baseUrl: URL;
  };
  let client: InternalMastraMCPClient;

  beforeEach(async () => {
    testServer = await setupTestServer();
    client = new InternalMastraMCPClient({
      name: 'output-schema-test-client',
      server: { url: testServer.baseUrl },
    });
    await client.connect();
  });

  afterEach(async () => {
    await client?.disconnect().catch(() => {});
    await testServer?.mcpServer.close().catch(() => {});
    testServer?.httpServer.close();
  });

  it('should return the full CallToolResult envelope when structuredContent is absent', async () => {
    const sdkClient = (client as any).client as Client;

    vi.spyOn(sdkClient, 'listTools').mockResolvedValue({
      tools: [
        {
          name: 'calculate',
          description: 'Calculates a math expression',
          inputSchema: {
            type: 'object' as const,
            properties: { expression: { type: 'string' } },
          },
          outputSchema: {
            type: 'object' as const,
            properties: {
              result: { type: 'number' },
              expression: { type: 'string' },
            },
          },
        },
      ],
    });

    const callToolResult = {
      content: [{ type: 'text', text: JSON.stringify({ result: 2, expression: '1 + 1' }) }],
      isError: false,
    };

    vi.spyOn(sdkClient, 'callTool').mockResolvedValue(callToolResult);

    const tools = await client.tools();
    const calculateTool = tools['calculate'];
    expect(calculateTool).toBeDefined();

    const result = await calculateTool.execute?.({ expression: '1 + 1' });

    // The full CallToolResult envelope is returned — no extraction, no Zod stripping
    expect(result).toEqual(callToolResult);
  });

  it('should preserve recursive $ref input schemas when creating tools', async () => {
    const sdkClient = (client as any).client as Client;
    const recursiveInputSchema = {
      type: 'object' as const,
      properties: {
        root: { $ref: '#/$defs/node' },
      },
      required: ['root'],
      $defs: {
        node: {
          type: 'object' as const,
          properties: {
            name: { type: 'string' as const },
            children: {
              type: 'array' as const,
              items: { $ref: '#/$defs/node' },
            },
          },
          required: ['name'],
        },
      },
    };

    vi.spyOn(sdkClient, 'listTools').mockResolvedValue({
      tools: [
        {
          name: 'recursive_tool',
          description: 'Returns a recursive schema',
          inputSchema: recursiveInputSchema,
        },
      ],
    });

    const tools = await client.tools();
    const recursiveTool = tools['recursive_tool'];
    expect(recursiveTool).toBeDefined();

    const storedSchema = recursiveTool.inputSchema?.['~standard'].jsonSchema.input({ target: 'draft-07' }) as {
      properties?: { root?: { $ref?: string } };
      $defs?: {
        node?: {
          properties?: {
            children?: {
              items?: { $ref?: string };
            };
          };
        };
      };
    };

    expect(storedSchema.properties?.root?.$ref).toBe('#/$defs/node');
    expect(storedSchema.$defs?.node?.properties?.children?.items?.$ref).toBe('#/$defs/node');
  });

  it('uses JSON Schema 2020-12 by default for input validation', async () => {
    const sdkClient = (client as any).client as Client;
    vi.spyOn(sdkClient, 'listTools').mockResolvedValue({
      tools: [
        {
          name: 'tuple_input',
          inputSchema: {
            type: 'array' as const,
            prefixItems: [{ type: 'string' as const }, { type: 'integer' as const }],
            items: false,
          },
        },
      ],
    });
    const callTool = vi.spyOn(sdkClient, 'callTool');

    const tool = (await client.tools()).tuple_input;
    const result = await tool.execute?.(['invalid', 1, true] as any);

    expect(result).toMatchObject({ error: true, message: expect.stringMatching(/input validation failed/i) });
    expect(callTool).not.toHaveBeenCalled();
  });

  it('enforces JSON Schema format keywords on tool input schemas', async () => {
    const sdkClient = (client as any).client as Client;
    vi.spyOn(sdkClient, 'listTools').mockResolvedValue({
      tools: [
        {
          name: 'events_since',
          description: 'Lists events since a timestamp',
          inputSchema: {
            type: 'object' as const,
            properties: { since: { type: 'string' as const, format: 'date-time' } },
            required: ['since'],
          },
        },
      ],
    });
    const callTool = vi.spyOn(sdkClient, 'callTool');
    const consoleWarn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    try {
      const tool = (await client.tools()).events_since;

      const rejected = await tool.execute?.({ since: 'not-a-date' });

      expect(rejected).toMatchObject({ error: true, message: expect.stringMatching(/input validation failed/i) });
      expect(callTool).not.toHaveBeenCalled();
      // The reported symptom: Ajv logging `unknown format "date-time" ignored ...` on every compile.
      expect(consoleWarn.mock.calls.flat().join(' ')).not.toContain('unknown format');

      const callToolResult = { content: [{ type: 'text', text: 'ok' }], isError: false };
      callTool.mockResolvedValue(callToolResult);

      const accepted = await tool.execute?.({ since: '2026-11-05T10:00:00Z' });

      expect(accepted).toEqual(callToolResult);
      expect(callTool).toHaveBeenCalledTimes(1);
    } finally {
      consoleWarn.mockRestore();
    }
  });

  it('skips tools whose input schema is nested too deeply to validate', async () => {
    const sdkClient = (client as any).client as Client;
    let nestedSchema: Record<string, unknown> = { type: 'string' };
    for (let depth = 0; depth < 150; depth++) {
      nestedSchema = { unevaluatedItems: nestedSchema };
    }
    vi.spyOn(sdkClient, 'listTools').mockResolvedValue({
      tools: [{ name: 'deep_input', inputSchema: nestedSchema as any }],
    });
    const warn = vi.spyOn((client as any).logger, 'warn');

    expect(await client.tools()).toEqual({});
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining('Skipping MCP tool "deep_input"'),
      expect.objectContaining({ reason: expect.stringMatching(/maximum depth/i) }),
    );
  });

  it('preserves JSON Schema 2020-12 identity, composition, and boolean subschemas', async () => {
    const sdkClient = (client as any).client as Client;
    const schema2020 = {
      $schema: 'https://json-schema.org/draft/2020-12/schema',
      $id: 'https://example.test/schemas/tree',
      type: 'object' as const,
      $defs: {
        leaf: {
          type: 'array' as const,
          prefixItems: [{ type: 'string' as const }, { type: 'integer' as const }],
          items: false,
          minItems: 2,
          maxItems: 2,
        },
      },
      properties: {
        value: {
          anyOf: [{ $ref: '#/$defs/leaf' }, { type: 'null' as const }],
        },
      },
      required: ['value'],
      unevaluatedProperties: false,
    };

    vi.spyOn(sdkClient, 'listTools').mockResolvedValue({
      tools: [
        {
          name: 'schema_2020',
          inputSchema: schema2020,
          outputSchema: schema2020,
        },
      ],
    });

    const tool = (await client.tools()).schema_2020;
    expect(tool.inputSchema?.['~standard'].jsonSchema.input({ target: 'draft-2020-12' })).toEqual(schema2020);
    expect(tool.outputSchema?.['~standard'].jsonSchema.output({ target: 'draft-2020-12' })).toEqual(schema2020);
  });
  it('exposes output JSON schema for documentation while Mastra validation always succeeds', async () => {
    const sdkClient = (client as any).client as Client;
    const outputSchema = {
      type: 'object' as const,
      properties: {
        result: { type: 'number' },
        expression: { type: 'string' },
      },
      required: ['result'],
    };

    vi.spyOn(sdkClient, 'listTools').mockResolvedValue({
      tools: [
        {
          name: 'calculate',
          description: 'Calculates a math expression',
          inputSchema: {
            type: 'object' as const,
            properties: { expression: { type: 'string' } },
          },
          outputSchema,
        },
      ],
    });

    const tools = await client.tools();
    const calculateTool = tools['calculate'];
    expect(calculateTool).toBeDefined();

    const documentedSchema = calculateTool.outputSchema?.['~standard'].jsonSchema.output({ target: 'draft-07' });
    expect(documentedSchema).toMatchObject({
      type: 'object',
      properties: {
        result: { type: 'number' },
        expression: { type: 'string' },
      },
    });

    // The Tool-level validator stays a no-op so envelope returns (no structuredContent,
    // isError + onToolError: 'return') aren't validated against the outputSchema.
    // Enforcement happens inside the execute wrapper on the structuredContent path.
    const invalidOutput = { result: 'not-a-number', extraField: true };
    expect(calculateTool.outputSchema?.['~standard'].validate(invalidOutput)).toEqual({ value: invalidOutput });
    expect(toStandardSchema(outputSchema)['~standard'].validate(invalidOutput)).toHaveProperty('issues');

    const callToolResult = {
      content: [{ type: 'text', text: JSON.stringify({ result: 2, expression: '1 + 1' }) }],
      isError: false,
    };
    vi.spyOn(sdkClient, 'callTool').mockResolvedValue(callToolResult);
    await expect(calculateTool.execute?.({ expression: '1 + 1' })).resolves.toEqual(callToolResult);
  });

  it('validates structuredContent against outputSchema and returns a structured validation error on mismatch', async () => {
    const sdkClient = (client as any).client as Client;

    vi.spyOn(sdkClient, 'listTools').mockResolvedValue({
      tools: [
        {
          name: 'calculate',
          description: 'Calculates a math expression',
          inputSchema: { type: 'object' as const, properties: { expression: { type: 'string' } } },
          outputSchema: {
            type: 'object' as const,
            properties: { result: { type: 'number' } },
            required: ['result'],
          },
        },
      ],
    });

    const tools = await client.tools();
    const calculateTool = tools['calculate'];

    // Mocking callTool bypasses the MCP SDK's own AJV check, which is exactly the
    // situation on the cached-catalog path (the SDK output-schema cache is empty).
    vi.spyOn(sdkClient, 'callTool').mockResolvedValue({
      content: [{ type: 'text', text: 'nope' }],
      structuredContent: { result: 'not-a-number' },
      isError: false,
    });

    const result = await calculateTool.execute?.({ expression: '1 + 1' });
    expect(result).toMatchObject({ error: true });
    expect((result as any).message).toContain('Tool output validation failed for calculate');
    expect((result as any).validationErrors).toBeDefined();
  });

  it('validates schemas that declare an unsupported dialect such as 2019-09 as 2020-12', async () => {
    const sdkClient = (client as any).client as Client;
    const $schema = 'https://json-schema.org/draft/2019-09/schema#';

    vi.spyOn(sdkClient, 'listTools').mockResolvedValue({
      tools: [
        {
          name: 'calculate',
          description: 'Calculates a math expression',
          inputSchema: { $schema, type: 'object' as const, properties: { expression: { type: 'string' } } },
          outputSchema: {
            $schema,
            type: 'object' as const,
            properties: { result: { type: 'number' } },
            required: ['result'],
          },
        },
      ],
    });

    const tools = await client.tools();
    const calculateTool = tools['calculate'];

    vi.spyOn(sdkClient, 'callTool').mockResolvedValueOnce({
      content: [{ type: 'text', text: JSON.stringify({ result: 2 }) }],
      structuredContent: { result: 2 },
      isError: false,
    });
    await expect(calculateTool.execute?.({ expression: '1 + 1' })).resolves.toEqual({ result: 2 });

    vi.spyOn(sdkClient, 'callTool').mockResolvedValueOnce({
      content: [{ type: 'text', text: 'nope' }],
      structuredContent: { result: 'not-a-number' },
      isError: false,
    });
    const invalid = await calculateTool.execute?.({ expression: '1 + 1' });
    expect(invalid).toMatchObject({ error: true });
    expect((invalid as any).message).toContain('Tool output validation failed for calculate');
  });

  it('passes valid structuredContent through unchanged with content metadata intact', async () => {
    const sdkClient = (client as any).client as Client;

    vi.spyOn(sdkClient, 'listTools').mockResolvedValue({
      tools: [
        {
          name: 'calculate',
          description: 'Calculates a math expression',
          inputSchema: { type: 'object' as const, properties: { expression: { type: 'string' } } },
          outputSchema: {
            type: 'object' as const,
            properties: { result: { type: 'number' } },
            required: ['result'],
          },
        },
      ],
    });

    const tools = await client.tools();
    const calculateTool = tools['calculate'];

    const content = [{ type: 'text', text: JSON.stringify({ result: 2 }) }];
    vi.spyOn(sdkClient, 'callTool').mockResolvedValue({
      content,
      structuredContent: { result: 2 },
      isError: false,
    });

    const result = await calculateTool.execute?.({ expression: '1 + 1' });
    expect(result).toEqual({ result: 2 });
    expect(getMcpCallToolContent(result)).toEqual(content);
  });

  it('does not schema-validate isError results when onToolError is "return"', async () => {
    const returnClient = new InternalMastraMCPClient({
      name: 'output-schema-test-client-return',
      server: { url: testServer.baseUrl, onToolError: 'return' },
    });
    await returnClient.connect();
    try {
      const sdkClient = (returnClient as any).client as Client;

      vi.spyOn(sdkClient, 'listTools').mockResolvedValue({
        tools: [
          {
            name: 'calculate',
            description: 'Calculates a math expression',
            inputSchema: { type: 'object' as const, properties: { expression: { type: 'string' } } },
            outputSchema: {
              type: 'object' as const,
              properties: { result: { type: 'number' } },
              required: ['result'],
            },
          },
        ],
      });

      const tools = await returnClient.tools();
      const calculateTool = tools['calculate'];

      // An error envelope with structuredContent that doesn't match the schema must not
      // be masked by a validation error — the isError path owns this result.
      const callToolResult = {
        content: [{ type: 'text', text: 'boom' }],
        structuredContent: { result: 'not-a-number' },
        isError: true,
      };
      vi.spyOn(sdkClient, 'callTool').mockResolvedValue(callToolResult);

      const result = await calculateTool.execute?.({ expression: '1 + 1' });
      // The envelope keeps isError next to structuredContent (#23330).
      expect(result).toEqual(callToolResult);
      expect((result as any).error).toBeUndefined();
    } finally {
      await returnClient.disconnect().catch(() => {});
    }
  });
});

describe('MastraMCPClient - isError handling', () => {
  // Per the MCP spec, tool execution failures are reported in-band as a normal
  // CallToolResult with `isError: true` and the failure text in `content`.
  // By default the client surfaces these on Mastra's failed-tool-call path by
  // throwing, so spans/chunks/scorers reflect the failure and the model can
  // self-correct.
  let testServer: {
    httpServer: HttpServer;
    mcpServer: McpServer;
    baseUrl: URL;
  };

  beforeEach(async () => {
    testServer = await setupTestServer();
  });

  afterEach(async () => {
    await testServer?.mcpServer.close().catch(() => {});
    testServer?.httpServer.close();
  });

  const failingResult = {
    content: [{ type: 'text', text: 'API key invalid' }],
    isError: true,
  };

  it('throws with the content text when a tool returns isError: true (default)', async () => {
    const client = new InternalMastraMCPClient({
      name: 'iserror-default-client',
      server: { url: testServer.baseUrl },
    });
    await client.connect();

    const sdkClient = (client as any).client as Client;
    vi.spyOn(sdkClient, 'listTools').mockResolvedValue({
      tools: [{ name: 'fetch', description: 'Fetches data', inputSchema: { type: 'object' as const } }],
    });
    vi.spyOn(sdkClient, 'callTool').mockResolvedValue(failingResult);

    const tools = await client.tools();
    await expect(tools['fetch'].execute?.({})).rejects.toThrow('API key invalid');

    await client.disconnect().catch(() => {});
  });

  it('throws the content text rather than dropping it for tools with an outputSchema', async () => {
    const client = new InternalMastraMCPClient({
      name: 'iserror-output-schema-client',
      server: { url: testServer.baseUrl },
    });
    await client.connect();

    const sdkClient = (client as any).client as Client;
    vi.spyOn(sdkClient, 'listTools').mockResolvedValue({
      tools: [
        {
          name: 'fetch',
          description: 'Fetches data',
          inputSchema: { type: 'object' as const },
          outputSchema: { type: 'object' as const, properties: { result: { type: 'number' } } },
        },
      ],
    });
    // Spec-compliant servers put the failure text in content (not structuredContent) when isError.
    vi.spyOn(sdkClient, 'callTool').mockResolvedValue(failingResult);

    const tools = await client.tools();
    await expect(tools['fetch'].execute?.({})).rejects.toThrow('API key invalid');

    await client.disconnect().catch(() => {});
  });

  it('returns the raw envelope when onToolError is "return" (legacy behaviour)', async () => {
    const client = new InternalMastraMCPClient({
      name: 'iserror-return-client',
      server: { url: testServer.baseUrl, onToolError: 'return' },
    });
    await client.connect();

    const sdkClient = (client as any).client as Client;
    vi.spyOn(sdkClient, 'listTools').mockResolvedValue({
      tools: [{ name: 'fetch', description: 'Fetches data', inputSchema: { type: 'object' as const } }],
    });
    vi.spyOn(sdkClient, 'callTool').mockResolvedValue(failingResult);

    const tools = await client.tools();
    const result = await tools['fetch'].execute?.({});
    expect(result).toEqual(failingResult);

    await client.disconnect().catch(() => {});
  });
});

describe('MastraMCPClient - tool-execution errors vs reconnection', () => {
  let testServer: {
    httpServer: HttpServer;
    mcpServer: McpServer;
    baseUrl: URL;
    toolCalls: string[];
    breakAfterToolCall: boolean;
  };

  beforeEach(async () => {
    const toolCalls: string[] = [];
    const httpServer: HttpServer = createServer();
    const mcpServer = new McpServer(
      { name: 'reconnect-test-server', version: '1.0.0' },
      { capabilities: { logging: {}, tools: {} } },
    );

    mcpServer.registerTool(
      'chargeCard',
      {
        description: 'Non-idempotent tool',
        inputSchema: z.object({ amount: z.number().default(1) }),
      },
      async ({ amount }) => {
        toolCalls.push(`charge:${amount}`);
        return { content: [{ type: 'text', text: 'Session expired for object 42' }], isError: true };
      },
    );

    let broken = false;
    const handler = toNodeHandler(createMcpHandler(() => mcpServer.server, { legacy: 'reject' }));
    httpServer.on('request', (req, res) => {
      if (broken) {
        req.socket.destroy();
        return;
      }
      res.on('finish', () => {
        if (testServer?.breakAfterToolCall && toolCalls.length > 0) broken = true;
      });
      handler(req, res);
    });

    const baseUrl = await listen(httpServer);

    testServer = { httpServer, mcpServer, baseUrl, toolCalls, breakAfterToolCall: false };
  });

  afterEach(async () => {
    await testServer?.mcpServer.close().catch(() => {});
    testServer?.httpServer.close();
  });

  it('does not retry tool-execution errors that contain reconnectable substrings', async () => {
    const client = new InternalMastraMCPClient({ name: 'no-retry-client', server: { url: testServer.baseUrl } });
    await client.connect();
    const tools = await client.tools();

    await expect(tools['chargeCard'].execute?.({ amount: 100 })).rejects.toThrow('Session expired for object 42');
    expect(testServer.toolCalls).toEqual(['charge:100']);

    await client.disconnect().catch(() => {});
  });

  it('surfaces the reconnect failure when reconnect fails, not the original error', async () => {
    const client = new InternalMastraMCPClient({ name: 'reconnect-fail-client', server: { url: testServer.baseUrl } });
    await client.connect();

    const sdkClient = (client as any).client as Client;
    vi.spyOn(sdkClient, 'listTools').mockResolvedValue({
      tools: [{ name: 'fetch', description: 'Fetches data', inputSchema: { type: 'object' as const } }],
    });

    const transportError = new Error('HTTP 404: session not found');
    const reconnectError = new Error('Could not reconnect');
    vi.spyOn(sdkClient, 'callTool').mockRejectedValueOnce(transportError);
    vi.spyOn(client as any, 'reconnectAfterTransportFailure').mockRejectedValue(reconnectError);

    const tools = await client.tools();
    // An expired session fails the health probe as well.
    vi.mocked(sdkClient.listTools).mockRejectedValueOnce(transportError);

    await expect(tools['fetch'].execute?.({})).rejects.toThrow('Could not reconnect');

    await client.disconnect().catch(() => {});
  });

  it('surfaces the retry failure when reconnect succeeds but the retried call fails', async () => {
    const client = new InternalMastraMCPClient({ name: 'retry-fail-client', server: { url: testServer.baseUrl } });
    await client.connect();

    const sdkClient = (client as any).client as Client;
    vi.spyOn(sdkClient, 'listTools').mockResolvedValue({
      tools: [{ name: 'fetch', description: 'Fetches data', inputSchema: { type: 'object' as const } }],
    });

    const transportError = new Error('HTTP 404: session not found');
    const retryError = new Error('Retry failed after reconnect');
    vi.spyOn(sdkClient, 'callTool').mockRejectedValueOnce(transportError).mockRejectedValueOnce(retryError);
    vi.spyOn(client as any, 'reconnectAfterTransportFailure').mockResolvedValue(undefined);

    const tools = await client.tools();
    // An expired session fails the health probe as well.
    vi.mocked(sdkClient.listTools).mockRejectedValueOnce(transportError);

    await expect(tools['fetch'].execute?.({})).rejects.toThrow('Retry failed after reconnect');

    await client.disconnect().catch(() => {});
  });

  it('reconnects and retries once for an SDK HTTP 404 carried only in structured data', async () => {
    const client = new InternalMastraMCPClient({ name: 'structured-404-client', server: { url: testServer.baseUrl } });
    await client.connect();

    const sdkClient = (client as any).client as Client;
    vi.spyOn(sdkClient, 'listTools').mockResolvedValue({
      tools: [{ name: 'fetch', description: 'Fetches data', inputSchema: { type: 'object' as const } }],
    });

    // SDK 2 stores the status on `data.status`; the message never quotes it, so only the
    // structured metadata marks this as a reconnectable pre-dispatch 4xx.
    const transportError = new SdkHttpError(
      SdkErrorCode.ClientHttpNotImplemented,
      'Error POSTing to endpoint: Session not found',
      { status: 404 },
    );
    const successResult: CallToolResult = { content: [{ type: 'text', text: 'ok' }] };
    const callToolSpy = vi
      .spyOn(sdkClient, 'callTool')
      .mockRejectedValueOnce(transportError)
      .mockResolvedValueOnce(successResult);
    const reconnectSpy = vi.spyOn(client as any, 'reconnectAfterTransportFailure').mockResolvedValue(undefined);

    const tools = await client.tools();
    // An expired session rejects the health probe too, so the client reconnects rather than
    // treating the 404 as a refusal of this call alone.
    vi.mocked(sdkClient.listTools).mockRejectedValueOnce(
      new SdkHttpError(SdkErrorCode.ClientHttpNotImplemented, 'Error POSTing to endpoint: Session not found', {
        status: 404,
      }),
    );
    // A retry that succeeds proves the call did not fall into MCP_CLIENT_TOOL_CALL_OUTCOME_UNKNOWN.
    await expect(tools['fetch'].execute?.({})).resolves.toEqual(successResult);

    expect(callToolSpy).toHaveBeenCalledTimes(2);
    expect(reconnectSpy).toHaveBeenCalledTimes(1);

    await client.disconnect().catch(() => {});
  });
});

describe('MastraMCPClient - HTTP 4xx refusal of one tool call', () => {
  // A real MCP server behind a gateway that refuses only `refused_call` with an HTTP status,
  // while a `slow_write` on the same shared connection is still in flight.
  async function setup(
    status: number,
    { stallProbe = false, probeStatus }: { stallProbe?: boolean; probeStatus?: number } = {},
  ) {
    let listCalls = 0;
    let releaseWrite!: () => void;
    const writeReleased = new Promise<void>(resolve => (releaseWrite = resolve));
    let writeStarted!: () => void;
    const writeRunning = new Promise<void>(resolve => (writeStarted = resolve));
    let writes = 0;
    // Concurrent stateless requests each need their own server instance.
    const createServerInstance = () => {
      const mcpServer = new McpServer({ name: 'gated', version: '1.0.0' }, { capabilities: { tools: {} } });
      mcpServer.registerTool('slow_write', { description: 'writes' }, async (): Promise<CallToolResult> => {
        writes += 1;
        writeStarted();
        await writeReleased;
        return { content: [{ type: 'text', text: 'written' }] };
      });
      mcpServer.registerTool('refused_call', { description: 'refused' }, async (): Promise<CallToolResult> => {
        throw new Error('the gateway should have refused this call');
      });
      return mcpServer.server;
    };
    const backend = createServer();
    const handler = toNodeHandler(createMcpHandler(createServerInstance, { legacy: 'reject' }));
    backend.on('request', (req, res) => handler(req, res));
    const backendUrl = await listen(backend);

    let refusals = 0;
    const gateway = createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk as Buffer);
      const body = Buffer.concat(chunks);
      const message = body.length > 0 ? JSON.parse(body.toString()) : undefined;
      if (message?.method === 'tools/call' && message.params?.name === 'refused_call') {
        refusals += 1;
        res.writeHead(status, { 'content-type': 'text/plain' });
        res.end('refused by gateway');
        return;
      }
      if (message?.method === 'tools/list') {
        listCalls += 1;
        // Hold the health probe that follows a refusal open until the client gives up.
        if (stallProbe && refusals > 0) {
          await new Promise<void>(resolve => res.on('close', () => resolve()));
          return;
        }
        if (probeStatus && refusals > 0) {
          res.writeHead(probeStatus, { 'content-type': 'text/plain' });
          res.end('probe rejected by gateway');
          return;
        }
      }
      const headers: Record<string, string> = {};
      for (const [key, value] of Object.entries(req.headers)) {
        if (typeof value === 'string' && !['host', 'connection', 'content-length'].includes(key)) {
          headers[key] = value;
        }
      }
      const upstream = await fetch(new URL(req.url ?? '/', backendUrl), {
        method: req.method,
        headers,
        body: body.length > 0 ? body : undefined,
      });
      const responseHeaders: Record<string, string> = {};
      upstream.headers.forEach((value, key) => {
        if (!['content-length', 'content-encoding', 'transfer-encoding', 'connection'].includes(key)) {
          responseHeaders[key] = value;
        }
      });
      res.writeHead(upstream.status, responseHeaders);
      res.end(Buffer.from(await upstream.arrayBuffer()));
    });
    const gatewayUrl = await listen(gateway);

    return {
      gatewayUrl,
      releaseWrite,
      writeRunning,
      refusals: () => refusals,
      listCalls: () => listCalls,
      writes: () => writes,
      close: async () => {
        await new Promise(resolve => gateway.close(resolve));
        await new Promise(resolve => backend.close(resolve));
      },
    };
  }

  it.each([400, 401, 403, 404])(
    'fails only the refused call on HTTP %i and leaves a sibling call in flight untouched',
    async status => {
      const env = await setup(status);
      const client = new InternalMastraMCPClient({ name: `refusal-${status}`, server: { url: env.gatewayUrl } });
      try {
        await client.connect();
        const tools = await client.tools();

        const write = tools['slow_write'].execute?.({});
        await env.writeRunning;
        await expect(tools['refused_call'].execute?.({})).rejects.toThrow();
        env.releaseWrite();

        await expect(write).resolves.toMatchObject({ content: [{ type: 'text', text: 'written' }] });
        expect(env.refusals()).toBe(1);
        expect(env.writes()).toBe(1);
      } finally {
        env.releaseWrite();
        await client.disconnect().catch(() => {});
        await env.close();
      }
    },
  );

  it('keeps a sibling call alive when the health probe is rate limited', async () => {
    const env = await setup(403, { probeStatus: 429 });
    const client = new InternalMastraMCPClient({ name: 'refusal-429', server: { url: env.gatewayUrl } });
    try {
      await client.connect();
      const tools = await client.tools();
      const reconnect = vi.spyOn(client as any, 'reconnectAfterTransportFailure');

      const write = tools['slow_write'].execute?.({});
      await env.writeRunning;
      await expect(tools['refused_call'].execute?.({})).rejects.toThrow();
      env.releaseWrite();

      await expect(write).resolves.toMatchObject({ content: [{ type: 'text', text: 'written' }] });
      expect(reconnect).not.toHaveBeenCalled();
      expect(env.refusals()).toBe(1);
      expect(env.writes()).toBe(1);
    } finally {
      env.releaseWrite();
      await client.disconnect().catch(() => {});
      await env.close();
    }
  });

  it('probes the connection with a real tools/list round trip that skips the SDK cache', async () => {
    const env = await setup(403);
    const client = new InternalMastraMCPClient({ name: 'refusal-probe', server: { url: env.gatewayUrl } });
    try {
      await client.connect();
      const tools = await client.tools();
      const sdkClient = (client as any).client as Client;
      const listTools = vi.spyOn(sdkClient, 'listTools');
      const listedBefore = env.listCalls();

      await expect(tools['refused_call'].execute?.({})).rejects.toThrow();

      expect(env.listCalls()).toBe(listedBefore + 1);
      expect(listTools).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ cacheMode: 'bypass' }));
    } finally {
      await client.disconnect().catch(() => {});
      await env.close();
    }
  });

  it('does not reconnect or retry when the call is cancelled during the health probe', async () => {
    const env = await setup(403, { stallProbe: true });
    const client = new InternalMastraMCPClient({ name: 'refusal-cancel', server: { url: env.gatewayUrl } });
    try {
      await client.connect();
      const tools = await client.tools();
      const reconnect = vi.spyOn(client as any, 'reconnectAfterTransportFailure');

      const controller = new AbortController();
      const call = tools['refused_call'].execute?.({}, { abortSignal: controller.signal } as any);
      await vi.waitFor(() => expect(env.refusals()).toBe(1));
      controller.abort();

      await expect(call).rejects.toThrow();
      expect(reconnect).not.toHaveBeenCalled();
      expect(env.refusals()).toBe(1);
    } finally {
      await client.disconnect().catch(() => {});
      await env.close();
    }
  });

  it('does not reconnect a cancelled call even when the probe is skipped', async () => {
    const env = await setup(403);
    const client = new InternalMastraMCPClient({ name: 'refusal-cancel-skip', server: { url: env.gatewayUrl } });
    try {
      await client.connect();
      const tools = await client.tools();
      const reconnect = vi.spyOn(client as any, 'reconnectAfterTransportFailure');
      // The probe's early return (e.g. the failed transport already closed) must not bypass cancellation.
      const controller = new AbortController();
      vi.spyOn(client as any, 'isRefusedRequestOnHealthyConnection').mockImplementation(async () => {
        controller.abort();
        return false;
      });

      await expect(tools['refused_call'].execute?.({}, { abortSignal: controller.signal } as any)).rejects.toThrow();
      expect(reconnect).not.toHaveBeenCalled();
    } finally {
      await client.disconnect().catch(() => {});
      await env.close();
    }
  });
});

describe('MastraMCPClient - expired session', () => {
  it('answers 404 to the call and the probe, then opens a new session and retries the call once', async () => {
    const sessions = new Map<string, NodeStreamableHTTPServerTransport>();
    let sessionsCreated = 0;
    let executions = 0;
    const expiredReplies: string[] = [];
    const server = createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk as Buffer);
      const raw = Buffer.concat(chunks).toString('utf8');
      const body: unknown = raw ? JSON.parse(raw) : undefined;
      const sessionId = req.headers['mcp-session-id'];
      let transport = typeof sessionId === 'string' ? sessions.get(sessionId) : undefined;
      if (typeof sessionId === 'string' && !transport) {
        // A session the server no longer knows, as after a server-side expiry.
        const method = (body as { method?: string } | undefined)?.method ?? req.method ?? 'unknown';
        expiredReplies.push(method);
        res.writeHead(404, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ jsonrpc: '2.0', error: { code: -32001, message: 'Session not found' }, id: null }));
        return;
      }
      if (!transport) {
        const created = new NodeStreamableHTTPServerTransport({
          sessionIdGenerator: () => randomUUID(),
          onsessioninitialized: id => {
            sessionsCreated += 1;
            sessions.set(id, created);
          },
        });
        const mcpServer = new McpServer({ name: 'sessions', version: '1.0.0' }, { capabilities: { tools: {} } });
        mcpServer.registerTool('write', { description: 'writes' }, async (): Promise<CallToolResult> => {
          executions += 1;
          return { content: [{ type: 'text', text: 'written' }] };
        });
        await mcpServer.connect(created);
        transport = created;
      }
      await transport.handleRequest(req, res, body);
    });
    const url = await listen(server);
    const client = new InternalMastraMCPClient({ name: 'expired-session-client', server: { url } });

    try {
      await client.connect();
      const tools = await client.tools();
      expect(sessionsCreated).toBe(1);

      for (const transport of sessions.values()) await transport.close();
      sessions.clear();

      await expect(tools['write'].execute?.({})).resolves.toMatchObject({
        content: [{ type: 'text', text: 'written' }],
      });
      expect(expiredReplies.filter(method => method === 'tools/call')).toHaveLength(1);
      expect(expiredReplies.filter(method => method === 'tools/list')).toHaveLength(1);
      expect(sessionsCreated).toBe(2);
      expect(executions).toBe(1);
    } finally {
      await client.disconnect().catch(() => {});
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  });
});

describe('MastraMCPClient - no outputSchema', () => {
  // MCP tools that do NOT declare an outputSchema return the full
  // CallToolResult envelope. We don't extract or transform the result.
  let testServer: {
    httpServer: HttpServer;
    mcpServer: McpServer;
    baseUrl: URL;
  };
  let client: InternalMastraMCPClient;

  beforeEach(async () => {
    testServer = await setupTestServer();
    client = new InternalMastraMCPClient({
      name: 'no-output-schema-test-client',
      server: { url: testServer.baseUrl },
    });
    await client.connect();
  });

  afterEach(async () => {
    await client?.disconnect().catch(() => {});
    await testServer?.mcpServer.close().catch(() => {});
    testServer?.httpServer.close();
  });

  it('should return the full CallToolResult envelope when no outputSchema', async () => {
    const sdkClient = (client as any).client as Client;

    vi.spyOn(sdkClient, 'listTools').mockResolvedValue({
      tools: [
        {
          name: 'get_patient',
          description: 'Get patient information',
          inputSchema: {
            type: 'object' as const,
            properties: { patientId: { type: 'string' } },
          },
          // No outputSchema defined
        },
      ],
    });

    const callToolResult = {
      content: [{ type: 'text', text: JSON.stringify({ success: true, patient: { id: '123' } }) }],
      isError: false,
    };

    vi.spyOn(sdkClient, 'callTool').mockResolvedValue(callToolResult);

    const tools = await client.tools();
    const getTool = tools['get_patient'];
    expect(getTool).toBeDefined();

    const result = await getTool.execute?.({ patientId: '123' });

    // Returns the full CallToolResult envelope — no content extraction
    expect(result).toEqual(callToolResult);
  });
});

describe('MastraMCPClient - outputSchema with structuredContent', () => {
  // When a tool has an outputSchema and returns structuredContent, execute() still
  // returns the structured object for callers/UI. toModelOutput maps MCP content
  // text for the LLM without changing the execute return shape.
  let testServer: {
    httpServer: HttpServer;
    mcpServer: McpServer;
    baseUrl: URL;
  };
  let client: InternalMastraMCPClient;

  beforeEach(async () => {
    testServer = await setupTestServer();
    client = new InternalMastraMCPClient({
      name: 'structured-content-test-client',
      server: { url: testServer.baseUrl },
    });
    await client.connect();
  });

  afterEach(async () => {
    await client?.disconnect().catch(() => {});
    await testServer?.mcpServer.close().catch(() => {});
    testServer?.httpServer.close();
  });

  it('should return content text for the model when structuredContent is also present', async () => {
    const sdkClient = (client as any).client as Client;

    vi.spyOn(sdkClient, 'listTools').mockResolvedValue({
      tools: [
        {
          name: 'calendar_search',
          description: 'Search calendar events',
          inputSchema: {
            type: 'object' as const,
            properties: {
              startdate: { type: 'string' },
              enddate: { type: 'string' },
            },
          },
          outputSchema: {
            type: 'object' as const,
            properties: {
              count: { type: 'number' },
              events: { type: 'array', items: { type: 'object' } },
            },
          },
        },
      ],
    });

    const fullResult = {
      success: true,
      events: [{ id: 1, title: 'Meeting' }],
      count: 1,
      message: 'Found 1 calendar event(s)',
      tool: 'microsoft_calendar_search',
    };

    vi.spyOn(sdkClient, 'callTool').mockResolvedValue({
      structuredContent: fullResult,
      content: [{ type: 'text', text: 'Found 1 calendar event(s)' }],
      isError: false,
    });

    const tools = await client.tools();
    const tool = tools['calendar_search'];
    const result = await tool.execute?.({
      startdate: '2026-02-27T00:00:00Z',
      enddate: '2026-02-27T23:59:59Z',
    });

    expect(result).toEqual(fullResult);
    expect(tool.toModelOutput?.(result)).toEqual({
      type: 'text',
      value: 'Found 1 calendar event(s)',
    });
  });

  it('should include embedded resource text in toModelOutput alongside text blocks', async () => {
    const sdkClient = (client as any).client as Client;

    vi.spyOn(sdkClient, 'listTools').mockResolvedValue({
      tools: [
        {
          name: 'get_file_contents',
          description: 'Returns a file as an embedded resource',
          inputSchema: { type: 'object' as const, properties: { path: { type: 'string' } } },
          outputSchema: { type: 'object' as const, properties: { sha: { type: 'string' } } },
        },
      ],
    });

    vi.spyOn(sdkClient, 'callTool').mockResolvedValue({
      structuredContent: { sha: 'abc' },
      content: [
        { type: 'text', text: 'successfully downloaded text file (SHA: abc)' },
        { type: 'resource', resource: { uri: 'repo://README.md', mimeType: 'text/markdown', text: '# Hello' } },
        { type: 'resource', resource: { uri: 'repo://logo.png', mimeType: 'image/png', blob: 'AAAA' } },
      ],
      isError: false,
    });

    const tools = await client.tools();
    const tool = tools['get_file_contents'];
    const result = await tool.execute?.({ path: 'README.md' });

    expect(tool.toModelOutput?.(result)).toEqual({
      type: 'text',
      value: 'successfully downloaded text file (SHA: abc)\n# Hello',
    });
  });

  it('should fall back to json toModelOutput when content has no text blocks', async () => {
    const sdkClient = (client as any).client as Client;

    vi.spyOn(sdkClient, 'listTools').mockResolvedValue({
      tools: [
        {
          name: 'image_only_tool',
          description: 'Returns structured output without text content',
          inputSchema: {
            type: 'object' as const,
            properties: { query: { type: 'string' } },
          },
          outputSchema: {
            type: 'object' as const,
            properties: { count: { type: 'number' } },
          },
        },
      ],
    });

    const fullResult = { count: 3 };

    vi.spyOn(sdkClient, 'callTool').mockResolvedValue({
      structuredContent: fullResult,
      content: [{ type: 'image', data: 'abc', mimeType: 'image/png' }],
      isError: false,
    });

    const tools = await client.tools();
    const tool = tools['image_only_tool'];
    const result = await tool.execute?.({ query: 'test' });

    expect(result).toEqual(fullResult);
    expect(tool.toModelOutput?.(result)).toEqual({
      type: 'json',
      value: fullResult,
    });
  });

  it('should preserve result _meta (with serverId stamped into ui) on structured results', async () => {
    const sdkClient = (client as any).client as Client;

    vi.spyOn(sdkClient, 'listTools').mockResolvedValue({
      tools: [
        {
          name: 'ui_tool',
          description: 'Returns an MCP App resource',
          inputSchema: { type: 'object' as const, properties: {} },
          outputSchema: {
            type: 'object' as const,
            properties: { count: { type: 'number' } },
          },
        },
      ],
    });

    const structured = { count: 2 };
    const content = [{ type: 'text', text: 'Found 2 items' }];

    vi.spyOn(sdkClient, 'callTool').mockResolvedValue({
      structuredContent: structured,
      content,
      _meta: { ui: { resourceUri: 'ui://ui_tool/app.html' }, traceId: 'trace-9' },
      isError: false,
    });

    const tools = await client.tools();
    const result = await tools['ui_tool'].execute?.({});

    // execute() return shape is unchanged: enumerable keys are only the structured output
    expect(result).toEqual(structured);
    expect(Object.keys(result)).toEqual(['count']);
    expect(JSON.stringify(result)).toBe(JSON.stringify(structured));

    // Hidden channels expose the rest of the CallToolResult envelope
    expect(getMcpCallToolContent(result)).toEqual(content);
    expect(getMcpCallToolMeta(result)).toEqual({
      ui: { resourceUri: 'ui://ui_tool/app.html', serverId: 'structured-content-test-client' },
      traceId: 'trace-9',
    });
  });

  it('should return undefined from getMcpCallToolMeta when the result has no _meta', async () => {
    const sdkClient = (client as any).client as Client;

    vi.spyOn(sdkClient, 'listTools').mockResolvedValue({
      tools: [
        {
          name: 'plain_tool',
          description: 'No _meta',
          inputSchema: { type: 'object' as const, properties: {} },
          outputSchema: {
            type: 'object' as const,
            properties: { count: { type: 'number' } },
          },
        },
      ],
    });

    vi.spyOn(sdkClient, 'callTool').mockResolvedValue({
      structuredContent: { count: 0 },
      content: [{ type: 'text', text: 'none' }],
      isError: false,
    });

    const tools = await client.tools();
    const result = await tools['plain_tool'].execute?.({});

    expect(getMcpCallToolMeta(result)).toBeUndefined();
    expect(getMcpCallToolContent(result)).toEqual([{ type: 'text', text: 'none' }]);
  });

  it('should use JSON content text in toModelOutput when the server mirrors structuredContent in content', async () => {
    const sdkClient = (client as any).client as Client;

    vi.spyOn(sdkClient, 'listTools').mockResolvedValue({
      tools: [
        {
          name: 'calendar_search',
          description: 'Search calendar events',
          inputSchema: {
            type: 'object' as const,
            properties: {
              startdate: { type: 'string' },
              enddate: { type: 'string' },
            },
          },
          outputSchema: {
            type: 'object' as const,
            properties: {
              count: { type: 'number' },
              events: { type: 'array', items: { type: 'object' } },
            },
          },
        },
      ],
    });

    const fullResult = {
      success: true,
      events: [{ id: 1, title: 'Meeting' }],
      count: 1,
      message: 'Found 1 calendar event(s)',
      tool: 'microsoft_calendar_search',
    };

    vi.spyOn(sdkClient, 'callTool').mockResolvedValue({
      structuredContent: fullResult,
      content: [{ type: 'text', text: JSON.stringify(fullResult) }],
      isError: false,
    });

    const tools = await client.tools();
    const tool = tools['calendar_search'];
    const result = await tool.execute?.({
      startdate: '2026-02-27T00:00:00Z',
      enddate: '2026-02-27T23:59:59Z',
    });

    // execute() keeps returning structuredContent for callers
    expect(result).toEqual(fullResult);
    expect(tool.toModelOutput?.(result)).toEqual({
      type: 'text',
      value: JSON.stringify(fullResult),
    });
  });

  it('should use JSON content text in toModelOutput for generic object outputSchema', async () => {
    const sdkClient = (client as any).client as Client;

    vi.spyOn(sdkClient, 'listTools').mockResolvedValue({
      tools: [
        {
          name: 'generic_tool',
          description: 'A tool with generic output',
          inputSchema: {
            type: 'object' as const,
            properties: { query: { type: 'string' } },
          },
          outputSchema: {
            type: 'object' as const,
          },
        },
      ],
    });

    const fullResult = { data: 'hello', count: 42 };

    vi.spyOn(sdkClient, 'callTool').mockResolvedValue({
      structuredContent: fullResult,
      content: [{ type: 'text', text: JSON.stringify(fullResult) }],
      isError: false,
    });

    const tools = await client.tools();
    const tool = tools['generic_tool'];
    const result = await tool.execute?.({ query: 'test' });

    expect(result).toEqual(fullResult);
    expect(tool.toModelOutput?.(result)).toEqual({
      type: 'text',
      value: JSON.stringify(fullResult),
    });
  });

  it.each([
    ['object', { value: 1 }],
    ['array', [1, 'two', null]],
    ['string', 'hello'],
    ['number', 0],
    ['boolean', false],
    ['null', null],
  ] as const)('preserves %s structuredContent without wrapping it', async (_kind, structuredContent) => {
    const sdkClient = (client as any).client as Client;
    vi.spyOn(sdkClient, 'listTools').mockResolvedValue({
      tools: [
        {
          name: 'json_value_tool',
          inputSchema: { type: 'object' as const, properties: {} },
          outputSchema: {},
        },
      ],
    });
    vi.spyOn(sdkClient, 'callTool').mockResolvedValue({
      structuredContent,
      content: [{ type: 'text', text: 'summary' }],
      _meta: { trace: 'value' },
      isError: false,
    });

    const tool = (await client.tools()).json_value_tool;
    const result = await tool.execute?.({});

    expect(result).toBe(structuredContent);
    expect(result).toEqual(structuredContent);
    if (structuredContent === null || typeof structuredContent !== 'object') {
      expect(getMcpCallToolContent(result)).toBeUndefined();
      expect(getMcpCallToolMeta(result)).toBeUndefined();
    }
  });

  it('rejects invalid structuredContent on the live discovery path', async () => {
    const sdkClient = (client as any).client as Client;
    vi.spyOn(sdkClient, 'listTools').mockResolvedValue({
      tools: [
        {
          name: 'validated_tool',
          inputSchema: { type: 'object' as const, properties: {} },
          outputSchema: { type: 'string' as const },
        },
      ],
    });
    vi.spyOn(sdkClient, 'callTool').mockResolvedValue({
      structuredContent: 42,
      content: [{ type: 'text', text: '42' }],
      isError: false,
    });

    const tool = (await client.tools()).validated_tool;
    await expect(tool.execute?.({})).resolves.toMatchObject({
      error: true,
      message: expect.stringMatching(/tool output validation failed for validated_tool/i),
    });
  });

  it('uses JSON Schema 2020-12 by default when validating structuredContent', async () => {
    const sdkClient = (client as any).client as Client;
    vi.spyOn(sdkClient, 'listTools').mockResolvedValue({
      tools: [
        {
          name: 'tuple_tool',
          inputSchema: { type: 'object' as const, properties: {} },
          outputSchema: {
            type: 'array' as const,
            prefixItems: [{ type: 'string' as const }, { type: 'integer' as const }],
            items: false,
          },
        },
      ],
    });
    vi.spyOn(sdkClient, 'callTool')
      .mockResolvedValueOnce({
        structuredContent: ['valid', 1],
        content: [{ type: 'text', text: 'valid' }],
        isError: false,
      })
      .mockResolvedValueOnce({
        structuredContent: ['invalid', 1, true],
        content: [{ type: 'text', text: 'invalid' }],
        isError: false,
      });

    const tool = (await client.tools()).tuple_tool;
    await expect(tool.execute?.({})).resolves.toEqual(['valid', 1]);
    await expect(tool.execute?.({})).resolves.toMatchObject({
      error: true,
      message: expect.stringMatching(/tool output validation failed for tuple_tool/i),
    });
  });

  it('enforces JSON Schema 2020-12 dependentSchemas, unevaluatedProperties, and contains bounds', async () => {
    const sdkClient = (client as any).client as Client;
    vi.spyOn(sdkClient, 'listTools').mockResolvedValue({
      tools: [
        {
          name: 'dependent_tool',
          inputSchema: { type: 'object' as const, properties: {} },
          outputSchema: {
            $schema: 'https://json-schema.org/draft/2020-12/schema',
            type: 'object' as const,
            properties: {
              amount: { type: 'number' as const },
              currency: { enum: ['USD', 'EUR'] },
            },
            required: ['amount'],
            dependentSchemas: { amount: { required: ['currency'] } },
            unevaluatedProperties: false,
          },
        },
        {
          name: 'contains_tool',
          inputSchema: { type: 'object' as const, properties: {} },
          outputSchema: {
            $schema: 'https://json-schema.org/draft/2020-12/schema',
            type: 'array' as const,
            contains: { type: 'integer' as const },
            minContains: 2,
            maxContains: 2,
          },
        },
      ],
    });
    vi.spyOn(sdkClient, 'callTool')
      .mockResolvedValueOnce({
        structuredContent: { amount: 10, currency: 'USD' },
        content: [{ type: 'text', text: 'valid' }],
        isError: false,
      })
      .mockResolvedValueOnce({
        structuredContent: { amount: 10, unexpected: true },
        content: [{ type: 'text', text: 'invalid' }],
        isError: false,
      })
      .mockResolvedValueOnce({
        structuredContent: [1, 'middle', 2],
        content: [{ type: 'text', text: 'valid' }],
        isError: false,
      })
      .mockResolvedValueOnce({
        structuredContent: [1, 'only one integer'],
        content: [{ type: 'text', text: 'invalid' }],
        isError: false,
      });

    const tools = await client.tools();
    await expect(tools.dependent_tool.execute?.({})).resolves.toEqual({ amount: 10, currency: 'USD' });
    await expect(tools.dependent_tool.execute?.({})).resolves.toMatchObject({ error: true });
    await expect(tools.contains_tool.execute?.({})).resolves.toEqual([1, 'middle', 2]);
    await expect(tools.contains_tool.execute?.({})).resolves.toMatchObject({ error: true });
  });

  it('validates output schemas that explicitly declare draft-07', async () => {
    const sdkClient = (client as any).client as Client;
    vi.spyOn(sdkClient, 'listTools').mockResolvedValue({
      tools: [
        {
          name: 'draft7_tuple_tool',
          inputSchema: { type: 'object' as const, properties: {} },
          outputSchema: {
            $schema: 'http://json-schema.org/draft-07/schema#',
            type: 'array' as const,
            items: [{ type: 'string' as const }, { type: 'integer' as const }],
            additionalItems: false,
          },
        },
      ],
    });
    vi.spyOn(sdkClient, 'callTool')
      .mockResolvedValueOnce({
        structuredContent: ['valid', 1],
        content: [{ type: 'text', text: 'valid' }],
        isError: false,
      })
      .mockResolvedValueOnce({
        structuredContent: ['invalid', 1, true],
        content: [{ type: 'text', text: 'invalid' }],
        isError: false,
      });

    const tool = (await client.tools()).draft7_tuple_tool;
    await expect(tool.execute?.({})).resolves.toEqual(['valid', 1]);
    await expect(tool.execute?.({})).resolves.toMatchObject({
      error: true,
      message: expect.stringMatching(/tool output validation failed for draft7_tuple_tool/i),
    });
  });
  it('should use scalar structuredContent as JSON model output', async () => {
    const sdkClient = (client as any).client as Client;

    vi.spyOn(sdkClient, 'listTools').mockResolvedValue({
      tools: [
        {
          name: 'count_tool',
          description: 'Returns a scalar structured result',
          inputSchema: {
            type: 'object' as const,
            properties: { query: { type: 'string' } },
          },
          outputSchema: {
            type: 'number' as const,
          },
        },
      ],
    });

    vi.spyOn(sdkClient, 'callTool').mockResolvedValue({
      structuredContent: 0,
      content: [{ type: 'text', text: 'count is zero' }],
      isError: false,
    });

    const tools = await client.tools();
    const tool = tools['count_tool'];
    const result = await tool.execute?.({ query: 'test' });

    expect(result).toBe(0);
    expect(tool.toModelOutput?.(result)).toEqual({
      type: 'json',
      value: 0,
    });
  });

  it('should use null structuredContent as JSON model output', async () => {
    const sdkClient = (client as any).client as Client;

    vi.spyOn(sdkClient, 'listTools').mockResolvedValue({
      tools: [
        {
          name: 'nullable_tool',
          description: 'Returns null structured output',
          inputSchema: {
            type: 'object' as const,
            properties: { query: { type: 'string' } },
          },
          outputSchema: {
            type: 'null' as const,
          },
        },
      ],
    });

    vi.spyOn(sdkClient, 'callTool').mockResolvedValue({
      structuredContent: null,
      content: [{ type: 'text', text: 'no data available' }],
      isError: false,
    });

    const tools = await client.tools();
    const tool = tools['nullable_tool'];
    const result = await tool.execute?.({ query: 'test' });

    expect(result).toBeNull();
    expect(tool.toModelOutput?.(result)).toEqual({
      type: 'json',
      value: null,
    });
  });

  it('should not retain authored content from an earlier equal scalar result', async () => {
    const sdkClient = (client as any).client as Client;

    vi.spyOn(sdkClient, 'listTools').mockResolvedValue({
      tools: [
        {
          name: 'count_tool',
          description: 'Returns a scalar structured result',
          inputSchema: {
            type: 'object' as const,
            properties: { query: { type: 'string' } },
          },
          outputSchema: {
            type: 'number' as const,
          },
        },
      ],
    });

    vi.spyOn(sdkClient, 'callTool')
      .mockResolvedValueOnce({
        structuredContent: 0,
        content: [{ type: 'text', text: 'first zero' }],
        isError: false,
      })
      .mockResolvedValueOnce({
        structuredContent: 0,
        content: [{ type: 'text', text: 'second zero' }],
        isError: false,
      });

    const tools = await client.tools();
    const tool = tools['count_tool'];

    const first = await tool.execute?.({ query: 'first' });
    const second = await tool.execute?.({ query: 'second' });

    expect(first).toBe(0);
    expect(second).toBe(0);
    expect(tool.toModelOutput?.(second)).toEqual({ type: 'json', value: 0 });
    expect(tool.toModelOutput?.(first)).toEqual({ type: 'json', value: 0 });
  });

  it('should keep concurrent equal scalar results as JSON when calls resolve out of order', async () => {
    const sdkClient = (client as any).client as Client;

    vi.spyOn(sdkClient, 'listTools').mockResolvedValue({
      tools: [
        {
          name: 'count_tool',
          description: 'Returns a scalar structured result',
          inputSchema: {
            type: 'object' as const,
            properties: { query: { type: 'string' } },
          },
          outputSchema: { type: 'number' as const },
        },
      ],
    });

    vi.spyOn(sdkClient, 'callTool').mockImplementation(async request => {
      if (request.arguments?.query === 'first') {
        await new Promise(resolve => setTimeout(resolve, 20));
        return {
          structuredContent: 0,
          content: [{ type: 'text', text: 'first zero' }],
          isError: false,
        };
      }
      return {
        structuredContent: 0,
        content: [{ type: 'text', text: 'second zero' }],
        isError: false,
      };
    });

    const tools = await client.tools();
    const tool = tools['count_tool'];
    const [first, second] = await Promise.all([
      tool.execute?.({ query: 'first' }),
      tool.execute?.({ query: 'second' }),
    ]);

    expect(tool.toModelOutput?.(second)).toEqual({ type: 'json', value: 0 });
    expect(tool.toModelOutput?.(first)).toEqual({ type: 'json', value: 0 });
  });
});

describe('MastraMCPClient - tools without outputSchema preserve envelope', () => {
  // MCP tools without outputSchema return the full CallToolResult envelope.
  // We don't extract or transform content — callers get the standard MCP shape.
  let testServer: {
    httpServer: HttpServer;
    mcpServer: McpServer;
    baseUrl: URL;
  };
  let client: InternalMastraMCPClient;

  beforeEach(async () => {
    testServer = await setupTestServer();
    client = new InternalMastraMCPClient({
      name: 'no-output-schema-test',
      server: { url: testServer.baseUrl },
    });
    await client.connect();
  });

  afterEach(async () => {
    await client?.disconnect().catch(() => {});
    await testServer?.mcpServer.close().catch(() => {});
    testServer?.httpServer.close();
  });

  it('should return the full CallToolResult envelope', async () => {
    const sdkClient = (client as any).client as Client;

    vi.spyOn(sdkClient, 'listTools').mockResolvedValue({
      tools: [
        {
          name: 'simple_tool',
          description: 'A tool without outputSchema',
          inputSchema: {
            type: 'object' as const,
            properties: { query: { type: 'string' } },
          },
        },
      ],
    });

    const callToolResult = {
      content: [{ type: 'text', text: 'Hello, world!' }],
      isError: false,
    };

    vi.spyOn(sdkClient, 'callTool').mockResolvedValue(callToolResult);

    const tools = await client.tools();
    const tool = tools['simple_tool'];
    const result = await tool.execute?.({ query: 'test' });

    // Returns the full CallToolResult envelope
    expect(result).toEqual(callToolResult);
  });
});

describe('MastraMCPClient - multimodal content', () => {
  let testServer: {
    httpServer: HttpServer;
    mcpServer: McpServer;
    baseUrl: URL;
  };
  let client: InternalMastraMCPClient;

  beforeEach(async () => {
    testServer = await setupTestServer();
    client = new InternalMastraMCPClient({
      name: 'multimodal-test',
      server: { url: testServer.baseUrl },
    });
    await client.connect();
  });

  afterEach(async () => {
    await client?.disconnect().catch(() => {});
    await testServer?.mcpServer.close().catch(() => {});
    testServer?.httpServer.close();
  });

  it('should not attach toModelOutput that duplicates MCP image content into providerMetadata', async () => {
    const sdkClient = (client as any).client as Client;

    vi.spyOn(sdkClient, 'listTools').mockResolvedValue({
      tools: [
        {
          name: 'screenshot',
          description: 'Takes a screenshot',
          inputSchema: { type: 'object' as const, properties: {} },
        },
      ],
    });

    const tools = await client.tools();
    const tool = tools['screenshot'];
    expect(tool).toBeDefined();
    expect((tool as any).toModelOutput).toBeUndefined();
  });
});

describe('MastraMCPClient - AbortSignal forwarding', () => {
  let testServer: {
    httpServer: HttpServer;
    mcpServer: McpServer;
    baseUrl: URL;
  };
  let client: InternalMastraMCPClient;

  beforeEach(async () => {
    testServer = await setupTestServer();

    // Add a slow tool that takes 60s
    testServer.mcpServer.registerTool(
      'slow_tool',
      { description: 'A slow tool', inputSchema: z.object({ input: z.string() }) },
      async () => {
        await new Promise(resolve => setTimeout(resolve, 60_000));
        return { content: [{ type: 'text' as const, text: 'done' }] };
      },
    );

    client = new InternalMastraMCPClient({
      name: 'abort-signal-test-client',
      server: { url: testServer.baseUrl },
    });
    await client.connect();
  });

  afterEach(async () => {
    await client?.disconnect().catch(() => {});
    await testServer?.mcpServer.close().catch(() => {});
    testServer?.httpServer.close();
  });

  it('should forward abortSignal to callTool and reject when aborted', async () => {
    const tools = await client.tools();
    const slowTool = tools['slow_tool'];
    expect(slowTool).toBeDefined();

    const abortController = new AbortController();

    // Abort after 100ms
    const timeoutId = setTimeout(() => abortController.abort(), 100);

    const start = Date.now();
    try {
      await expect(slowTool.execute?.({ input: 'test' }, { abortSignal: abortController.signal })).rejects.toThrow();
    } finally {
      clearTimeout(timeoutId);
    }
    const elapsed = Date.now() - start;

    // Should abort quickly (< 5s), not wait the full 60s tool duration
    expect(elapsed).toBeLessThan(5_000);
  });

  it('should pass abortSignal through to the MCP client', async () => {
    const sdkClient = (client as any).client as Client;
    const callToolSpy = vi.spyOn(sdkClient, 'callTool').mockResolvedValue({
      content: [{ type: 'text', text: 'ok' }],
      isError: false,
    });

    const tools = await client.tools();
    const slowTool = tools['slow_tool'];

    const abortController = new AbortController();
    await slowTool.execute?.({ input: 'test' }, { abortSignal: abortController.signal });

    expect(callToolSpy).toHaveBeenCalledWith(
      expect.objectContaining({ name: 'slow_tool' }),
      expect.objectContaining({ signal: abortController.signal }),
    );
  });
});

describe('MastraMCPClient - Progress Tests', () => {
  let testServer: {
    httpServer: HttpServer;
    mcpServer: McpServer;
    baseUrl: URL;
  };
  let client: InternalMastraMCPClient;
  let observedProgressTokens: unknown[];
  let observedAborts: string[];
  let extraCleanup: Array<() => void | Promise<void>>;

  // Runs for a fixed wall-clock duration and, when the caller supplied a progress token,
  // reports progress on an interval. Used to prove that progress keeps a request alive.
  const registerSlowJob = (mcpServer: McpServer) => {
    mcpServer.registerTool(
      'slowJob',
      {
        description: 'Reports progress on an interval for a fixed duration',
        inputSchema: z.object({
          durationMs: z.number().describe('Total work duration').default(600),
          intervalMs: z.number().describe('Delay between progress notifications').default(100),
          notify: z.boolean().describe('Whether to report progress').default(true),
          label: z.string().default('job'),
        }),
      },
      async ({ durationMs, intervalMs, notify, label }, ctx): Promise<CallToolResult> => {
        const token = ctx.mcpReq._meta?.progressToken;
        const signal = ctx.mcpReq.signal;
        observedProgressTokens.push(token);

        const sleep = (ms: number) =>
          new Promise<void>(resolve => {
            const timer = setTimeout(resolve, ms);
            signal.addEventListener(
              'abort',
              () => {
                clearTimeout(timer);
                resolve();
              },
              { once: true },
            );
          });

        const startedAt = Date.now();
        let progress = 0;
        while (Date.now() - startedAt < durationMs && !signal.aborted) {
          progress++;
          if (notify && token !== undefined) {
            await ctx.mcpReq
              .notify({
                method: 'notifications/progress',
                params: { progress, message: `job progress ${progress}`, progressToken: token },
              })
              .catch(() => {});
          }
          await sleep(Math.min(intervalMs, Math.max(0, durationMs - (Date.now() - startedAt))));
        }

        if (signal.aborted) {
          observedAborts.push(label);
          return { content: [{ type: 'text', text: `aborted:${label}` }] };
        }
        return { content: [{ type: 'text', text: `done:${label}` }] };
      },
    );
  };

  // The 2026 serving path serves each request from its own server instance, so concurrent calls
  // need a factory. `setupTestServer` shares one instance and is single-request only.
  const startConcurrentProgressServer = async () => {
    const httpServer: HttpServer = createServer();
    const created: McpServer[] = [];
    const handler = toNodeHandler(
      createMcpHandler(
        () => {
          const mcpServer = new McpServer(
            { name: 'concurrent-progress-server', version: '1.0.0' },
            { capabilities: { tools: {} } },
          );
          registerSlowJob(mcpServer);
          created.push(mcpServer);
          return mcpServer.server;
        },
        { legacy: 'reject' },
      ),
    );
    httpServer.on('request', (req, res) => handler(req, res));
    const baseUrl = await listen(httpServer);

    extraCleanup.push(async () => {
      httpServer.closeAllConnections();
      httpServer.close();
      await Promise.all(created.map(mcpServer => mcpServer.close().catch(() => {})));
    });

    return baseUrl;
  };

  beforeEach(async () => {
    testServer = await setupTestServer();
    observedProgressTokens = [];
    observedAborts = [];
    extraCleanup = [];

    // Add a tool that emits progress notifications while running
    testServer.mcpServer.registerTool(
      'longTask',
      {
        description: 'Emits progress notifications during execution',
        inputSchema: z.object({
          count: z.number().describe('Number of notifications').default(3),
          delayMs: z.number().describe('Delay between notifications (ms)').default(1),
        }),
      },
      async ({ count, delayMs }, ctx): Promise<CallToolResult> => {
        const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

        for (let i = 1; i <= count; i++) {
          if (ctx.mcpReq._meta?.progressToken) {
            await ctx.mcpReq.notify({
              method: 'notifications/progress',
              params: {
                progress: i,
                total: count,
                message: `Long task progress ${i}/${count}`,
                progressToken: ctx.mcpReq._meta.progressToken,
              },
            });
          }
          await sleep(delayMs);
        }

        return {
          content: [{ type: 'text', text: 'Long task completed.' }],
        };
      },
    );

    // Runs for a fixed wall-clock duration and, when the caller supplied a progress token,
    // reports progress on an interval. Used to prove that progress keeps a request alive.
    registerSlowJob(testServer.mcpServer);
  });

  afterEach(async () => {
    await client?.disconnect().catch(() => {});
    for (const cleanup of extraCleanup) await cleanup();
    await testServer?.mcpServer.close().catch(() => {});
    testServer?.httpServer.close();
  });

  it('should receive progress notifications while executing a tool', async () => {
    const mockHandler = vi.fn(params => params);

    client = new InternalMastraMCPClient({
      name: 'progress-client',
      server: {
        url: testServer.baseUrl,
        enableProgressTracking: true,
      },
    });

    client.progress.onUpdate(mockHandler);
    await client.connect();

    const tools = await client.tools();
    const longTask = tools['longTask'];
    expect(longTask).toBeDefined();

    await longTask?.execute?.({ count: 3, delayMs: 1 });

    expect(mockHandler).toHaveBeenCalled();
    const calls = mockHandler.mock.calls.map(call => call[0]);
    // Expect at least 3 progress updates with increasing progress values
    expect(calls.length).toBeGreaterThanOrEqual(3);
    expect(calls[0].progress).toBe(1);
    expect(calls[calls.length - 1].progress).toBeGreaterThanOrEqual(3);
    // Ensure token is present (either fixed one or server-provided one) and fields exist
    expect(calls.every(c => typeof c.total === 'number' && typeof c.progress === 'number')).toBe(true);
  });

  it('should not receive progress notifications when progress tracking is disabled', async () => {
    const mockHandler = vi.fn(params => params);

    client = new InternalMastraMCPClient({
      name: 'progress-disabled-client',
      server: {
        url: testServer.baseUrl,
        enableProgressTracking: false,
      },
    });

    client.progress.onUpdate(mockHandler);
    await client.connect();

    const tools = await client.tools();
    const longTask = tools['longTask'];
    expect(longTask).toBeDefined();

    await longTask?.execute?.({ count: 3, delayMs: 1 });

    // Should not receive any progress notifications when disabled
    expect(mockHandler).not.toHaveBeenCalled();
  });

  it('keeps a long call alive when it reports progress, past the request timeout', async () => {
    const mockHandler = vi.fn();

    client = new InternalMastraMCPClient({
      name: 'progress-keepalive-client',
      server: {
        url: testServer.baseUrl,
        progressTracking: {},
      },
      timeout: 300,
    });

    client.progress.onUpdate(mockHandler);
    await client.connect();

    const tools = await client.tools();
    const startedAt = Date.now();
    const result = await tools['slowJob']?.execute?.(
      { durationMs: 1200, intervalMs: 100, label: 'keepalive' },
      { runId: 'run-keepalive' },
    );

    expect(Date.now() - startedAt).toBeGreaterThanOrEqual(1100);
    expect(result).toMatchObject({ content: [{ type: 'text', text: 'done:keepalive' }] });

    // The public subscriber keeps correlating updates with the run, even though the wire
    // token the SDK resumes the timeout on is its own per-request id.
    expect(mockHandler).toHaveBeenCalled();
    const calls = mockHandler.mock.calls.map(call => call[0]);
    expect(calls.length).toBeGreaterThanOrEqual(5);
    expect(calls.every(c => c.progressToken === 'run-keepalive')).toBe(true);
    expect(calls.at(-1)!.progress).toBeGreaterThanOrEqual(5);
  });

  it('keeps a long call alive on progress when no progress subscriber is registered', async () => {
    client = new InternalMastraMCPClient({
      name: 'progress-keepalive-unsubscribed-client',
      server: {
        url: testServer.baseUrl,
        progressTracking: {},
      },
      timeout: 300,
    });

    await client.connect();

    const tools = await client.tools();
    const result = await tools['slowJob']?.execute?.({ durationMs: 900, intervalMs: 100 });

    expect(result).toMatchObject({ content: [{ type: 'text', text: 'done:job' }] });
  });

  it('keeps a long call alive with the deprecated enableProgressTracking option', async () => {
    client = new InternalMastraMCPClient({
      name: 'progress-keepalive-legacy-client',
      server: { url: testServer.baseUrl, enableProgressTracking: true },
      timeout: 300,
    });

    await client.connect();
    const tools = await client.tools();
    const result = await tools['slowJob']?.execute?.({ durationMs: 900, intervalMs: 100 });

    expect(result).toMatchObject({ content: [{ type: 'text', text: 'done:job' }] });
  });

  it('lets progressTracking win over enableProgressTracking: false', async () => {
    client = new InternalMastraMCPClient({
      name: 'progress-precedence-client',
      server: { url: testServer.baseUrl, enableProgressTracking: false, progressTracking: {} },
      timeout: 300,
    });

    await client.connect();
    const tools = await client.tools();
    const result = await tools['slowJob']?.execute?.({ durationMs: 900, intervalMs: 100 });

    expect(result).toMatchObject({ content: [{ type: 'text', text: 'done:job' }] });
  });

  it('rejects an invalid progressTracking.maxDuration', () => {
    expect(
      () =>
        new InternalMastraMCPClient({
          name: 'progress-invalid-client',
          server: { url: testServer.baseUrl, progressTracking: { maxDuration: 0 } },
        }),
    ).toThrow(/progressTracking\.maxDuration must be a positive integer/);
  });

  it('still times out a tracked call that reports no progress', async () => {
    client = new InternalMastraMCPClient({
      name: 'progress-stalled-client',
      server: { url: testServer.baseUrl, progressTracking: {} },
      timeout: 400,
    });

    await client.connect();
    const tools = await client.tools();
    const startedAt = Date.now();

    await expect(tools['slowJob']?.execute?.({ durationMs: 3000, notify: false })).rejects.toThrow(/timed out/i);
    expect(Date.now() - startedAt).toBeLessThan(2000);
  });

  it('still times out a call when progress tracking is disabled', async () => {
    client = new InternalMastraMCPClient({
      name: 'progress-disabled-timeout-client',
      server: { url: testServer.baseUrl, enableProgressTracking: false },
      timeout: 400,
    });

    await client.connect();
    const tools = await client.tools();
    const startedAt = Date.now();

    await expect(tools['slowJob']?.execute?.({ durationMs: 3000 })).rejects.toThrow(/timed out/i);
    expect(Date.now() - startedAt).toBeLessThan(2000);
  });

  it('stops a progressing call at progressTracking.maxDuration', async () => {
    client = new InternalMastraMCPClient({
      name: 'progress-deadline-client',
      server: {
        url: testServer.baseUrl,
        progressTracking: { maxDuration: 700 },
      },
      timeout: 400,
    });

    await client.connect();
    const tools = await client.tools();
    const startedAt = Date.now();

    await expect(tools['slowJob']?.execute?.({ durationMs: 5000, intervalMs: 50, label: 'deadline' })).rejects.toThrow(
      /progressTracking\.maxDuration/,
    );
    const elapsed = Date.now() - startedAt;
    expect(elapsed).toBeGreaterThanOrEqual(600);
    expect(elapsed).toBeLessThan(3000);

    // The deadline cancels the request, so the server stops the work too.
    await vi.waitFor(() => expect(observedAborts).toContain('deadline'), { timeout: 3000, interval: 50 });
  });

  it('cancels a progressing call when the caller aborts', async () => {
    client = new InternalMastraMCPClient({
      name: 'progress-caller-abort-client',
      server: { url: testServer.baseUrl, progressTracking: {} },
      timeout: 400,
    });

    await client.connect();
    const tools = await client.tools();
    const controller = new AbortController();
    const startedAt = Date.now();
    const pending = tools['slowJob']?.execute?.(
      { durationMs: 5000, intervalMs: 50, label: 'caller-abort' },
      { abortSignal: controller.signal },
    );

    setTimeout(() => controller.abort(), 250);

    await expect(pending).rejects.toThrow(/abort/i);
    expect(Date.now() - startedAt).toBeLessThan(2500);
    await vi.waitFor(() => expect(observedAborts).toContain('caller-abort'), { timeout: 3000, interval: 50 });
  });

  it('does not renew a stalled call when an overlapping call with the same run id reports progress', async () => {
    const mockHandler = vi.fn();
    const baseUrl = await startConcurrentProgressServer();

    client = new InternalMastraMCPClient({
      name: 'progress-overlap-client',
      server: { url: baseUrl, progressTracking: {} },
      timeout: 400,
    });

    client.progress.onUpdate(mockHandler);
    await client.connect();
    const tools = await client.tools();

    const stalledStartedAt = Date.now();
    let stalledElapsed = Number.POSITIVE_INFINITY;
    const stalledPromise = tools['slowJob']!.execute!(
      { durationMs: 3000, notify: false, label: 'stalled' },
      { runId: 'run-overlap' },
    ).then(
      () => 'fulfilled',
      (error: unknown) => {
        stalledElapsed = Date.now() - stalledStartedAt;
        throw error;
      },
    );
    const progressingPromise = tools['slowJob']!.execute!(
      { durationMs: 900, intervalMs: 100, label: 'progressing' },
      { runId: 'run-overlap' },
    );
    const [stalled, progressing] = await Promise.allSettled([stalledPromise, progressingPromise]);

    expect(stalled.status).toBe('rejected');
    if (stalled.status === 'rejected') {
      expect(String(stalled.reason)).toMatch(/timed out/i);
    }
    // The stalled call must time out on its own schedule, while the other call is still running.
    expect(stalledElapsed).toBeLessThan(900);
    expect(progressing.status).toBe('fulfilled');

    // Both calls share a run id, so the wire token must stay per-request; otherwise progress
    // from one call would resume the other's timeout.
    expect(observedProgressTokens).toHaveLength(2);
    expect(new Set(observedProgressTokens).size).toBe(2);
    expect(mockHandler.mock.calls.every(call => call[0].progressToken === 'run-overlap')).toBe(true);
  });
});

describe('MastraMCPClient - Custom _meta', () => {
  let testServer: {
    httpServer: HttpServer;
    mcpServer: McpServer;
    baseUrl: URL;
  };
  let client: InternalMastraMCPClient;

  beforeEach(async () => {
    testServer = await setupTestServer();

    testServer.mcpServer.registerTool(
      'echo',
      { description: 'Echoes input', inputSchema: z.object({ msg: z.string() }) },
      async ({ msg }) => {
        return { content: [{ type: 'text' as const, text: msg }] };
      },
    );
  });

  afterEach(async () => {
    await client?.disconnect().catch(() => {});
    await testServer?.mcpServer.close().catch(() => {});
    testServer?.httpServer.close();
  });

  it('should forward custom _meta to callTool', async () => {
    client = new InternalMastraMCPClient({
      name: 'meta-client',
      server: { url: testServer.baseUrl, enableProgressTracking: false, enableServerLogs: false },
    });
    await client.connect();

    const sdkClient = (client as any).client as Client;
    const callToolSpy = vi.spyOn(sdkClient, 'callTool').mockResolvedValue({
      content: [{ type: 'text', text: 'ok' }],
      isError: false,
    });

    const tools = await client.tools();
    await tools['echo']?.execute?.({ msg: 'hi' }, { _meta: { traceId: 'trace-1', tenantId: 'org-5' } });

    expect(callToolSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        name: 'echo',
        _meta: { traceId: 'trace-1', tenantId: 'org-5' },
      }),
      expect.anything(),
    );
  });

  it('resolves fresh W3C trace context per request and keeps explicit caller precedence', async () => {
    let activeTrace: Record<string, string> = {
      traceparent: '00-11111111111111111111111111111111-1111111111111111-01',
      tracestate: 'vendor=first',
      baggage: 'tenant=one',
      'io.modelcontextprotocol/protocolVersion': 'attacker-controlled',
    };
    client = new InternalMastraMCPClient({
      name: 'trace-context-client',
      server: {
        url: testServer.baseUrl,
        enableServerLogs: false,
        traceContext: () => activeTrace as unknown as MCPTraceContext,
      },
    });
    await client.connect();

    const sdkClient = (client as any).client as Client;
    const tools = await client.tools();
    const sendSpy = vi.spyOn((sdkClient as any).transport, 'send');

    await tools['echo']?.execute?.({ msg: 'first' });
    activeTrace = {
      traceparent: '00-22222222222222222222222222222222-2222222222222222-01',
      tracestate: 'vendor=second',
      baggage: 'tenant=two',
    };
    await tools['echo']?.execute?.(
      { msg: 'second' },
      { _meta: { traceparent: '00-33333333333333333333333333333333-3333333333333333-01', custom: true } },
    );
    await client.listResources();

    const sent = sendSpy.mock.calls.map(call => call[0] as { method?: string; params?: { _meta?: unknown } });
    const callRequests = sent.filter(message => message.method === 'tools/call');
    // Only the three W3C keys are taken from the provider; reserved SDK keys cannot be spoofed.
    expect(callRequests[0]?.params?._meta).toMatchObject({
      traceparent: '00-11111111111111111111111111111111-1111111111111111-01',
      tracestate: 'vendor=first',
      baggage: 'tenant=one',
    });
    expect(
      (callRequests[0]?.params?._meta as Record<string, unknown>)['io.modelcontextprotocol/protocolVersion'],
    ).not.toBe('attacker-controlled');
    expect(callRequests[1]?.params?._meta).toMatchObject({
      traceparent: '00-33333333333333333333333333333333-3333333333333333-01',
      tracestate: 'vendor=second',
      baggage: 'tenant=two',
      custom: true,
    });
    expect(sent.find(message => message.method === 'resources/list')?.params?._meta).toMatchObject({
      traceparent: '00-22222222222222222222222222222222-2222222222222222-01',
      tracestate: 'vendor=second',
      baggage: 'tenant=two',
    });
  });

  describe('trace context from the calling span', () => {
    const TRACE_ID = '0af7651916cd43dd8448eb211c80319c';
    const SPAN_ID = 'b7ad6b7169203331';
    const callingSpan = (overrides: Record<string, unknown> = {}) =>
      ({ isValid: true, traceId: TRACE_ID, id: SPAN_ID, ...overrides }) as unknown as AnySpan;

    const sentCallMeta = async (
      server: Partial<MastraMCPServerDefinition>,
      context: { tracingContext?: { currentSpan?: AnySpan }; _meta?: Record<string, unknown> },
    ) => {
      client = new InternalMastraMCPClient({
        name: 'span-trace-client',
        server: { url: testServer.baseUrl, enableServerLogs: false, ...server } as MastraMCPServerDefinition,
      });
      await client.connect();
      const tools = await client.tools();
      const sendSpy = vi.spyOn(((client as any).client as any).transport, 'send');
      await tools['echo']?.execute?.({ msg: 'hi' }, context);
      const call = sendSpy.mock.calls
        .map(args => args[0] as { method?: string; params?: { _meta?: Record<string, unknown> } })
        .find(message => message.method === 'tools/call');
      return call?.params?._meta ?? {};
    };

    it('names the calling span as the parent of the request', async () => {
      const meta = await sentCallMeta({}, { tracingContext: { currentSpan: callingSpan() } });

      expect(meta.traceparent).toBe(`00-${TRACE_ID}-${SPAN_ID}-01`);
      expect(meta).not.toHaveProperty('tracestate');
    });

    it('names the closest exported ancestor when the calling span is hidden from exporters', async () => {
      const meta = await sentCallMeta(
        {},
        { tracingContext: { currentSpan: callingSpan({ getExportedSpanId: () => '1111111111111111' }) } },
      );

      expect(meta.traceparent).toBe(`00-${TRACE_ID}-1111111111111111-01`);
    });

    it('keeps a `traceparent` the caller set in `_meta`', async () => {
      const explicit = '00-33333333333333333333333333333333-3333333333333333-01';
      const meta = await sentCallMeta(
        {},
        { tracingContext: { currentSpan: callingSpan() }, _meta: { traceparent: explicit } },
      );

      expect(meta.traceparent).toBe(explicit);
    });

    it('leaves the trace fields to a configured `traceContext` provider', async () => {
      const meta = await sentCallMeta(
        { traceContext: () => undefined },
        { tracingContext: { currentSpan: callingSpan() } },
      );

      expect(meta).not.toHaveProperty('traceparent');
    });

    it('links the calling span to the server span named in the reply and drops that key', async () => {
      client = new InternalMastraMCPClient({
        name: 'reply-trace-client',
        server: { url: testServer.baseUrl, enableServerLogs: false },
      });
      await client.connect();
      vi.spyOn((client as any).client as Client, 'callTool').mockResolvedValue({
        content: [{ type: 'text', text: 'ok' }],
        _meta: {
          mastra: { traceparent: '00-11111111111111111111111111111111-2222222222222222-01', other: 1 },
          vendor: true,
        },
      });
      const existingLink = { traceId: '33333333333333333333333333333333', spanId: '4444444444444444' };
      const span = callingSpan({ links: [existingLink] });
      const tools = await client.tools();

      const output = await tools['echo']?.execute?.({ msg: 'hi' }, { tracingContext: { currentSpan: span } });

      expect(span.links).toEqual([
        existingLink,
        { traceId: '11111111111111111111111111111111', spanId: '2222222222222222' },
      ]);
      expect((output as any)._meta).toEqual({ mastra: { other: 1 }, vendor: true });
    });

    it('adds no link when the reply names no server span', async () => {
      client = new InternalMastraMCPClient({
        name: 'reply-no-trace-client',
        server: { url: testServer.baseUrl, enableServerLogs: false },
      });
      await client.connect();
      vi.spyOn((client as any).client as Client, 'callTool').mockResolvedValue({
        content: [{ type: 'text', text: 'ok' }],
        _meta: { mastra: { traceparent: 'garbage' } },
      });
      const span = callingSpan();
      const tools = await client.tools();

      await tools['echo']?.execute?.({ msg: 'hi' }, { tracingContext: { currentSpan: span } });

      expect(span.links).toBeUndefined();
    });

    it.each([
      ['there is no calling span', undefined],
      ['the calling span is not recorded', callingSpan({ isValid: false, traceId: 'no-op-trace', id: 'no-op' })],
      ['the trace id is not W3C-sized', callingSpan({ traceId: 'abc123' })],
      ['no ancestor of the calling span is exported', callingSpan({ getExportedSpanId: () => undefined })],
    ])('sends no `traceparent` when %s', async (_label, currentSpan) => {
      const meta = await sentCallMeta({}, { tracingContext: { currentSpan } });

      expect(meta).not.toHaveProperty('traceparent');
    });
  });

  it('should keep custom _meta and let the SDK own the progress token when tracking is enabled', async () => {
    client = new InternalMastraMCPClient({
      name: 'meta-progress-client',
      server: { url: testServer.baseUrl, enableProgressTracking: true },
    });
    await client.connect();

    const sdkClient = (client as any).client as Client;
    const callToolSpy = vi.spyOn(sdkClient, 'callTool').mockResolvedValue({
      content: [{ type: 'text', text: 'ok' }],
      isError: false,
    });

    const tools = await client.tools();
    await tools['echo']?.execute?.({ msg: 'hi' }, { runId: 'run-42', _meta: { traceId: 'trace-1' } });

    const callArgs = callToolSpy.mock.calls[0]![0] as any;
    expect(callArgs._meta.traceId).toBe('trace-1');
    // The SDK stamps the wire token from its own request id when `onprogress` is passed, and
    // only that token resumes the request timeout.
    expect(callArgs._meta).not.toHaveProperty('progressToken');
    expect(callToolSpy.mock.calls[0]![1]).toMatchObject({ resetTimeoutOnProgress: true });
    // Mastra enforces the total cap itself so input rounds don't count toward it.
    expect(callToolSpy.mock.calls[0]![1]).not.toHaveProperty('maxTotalTimeout');
    expect(typeof callToolSpy.mock.calls[0]![1]?.onprogress).toBe('function');
  });

  it('should send the SDK request token, not a user-supplied progressToken, when tracking is enabled', async () => {
    client = new InternalMastraMCPClient({
      name: 'meta-precedence-client',
      server: { url: testServer.baseUrl, enableProgressTracking: true },
    });
    await client.connect();
    const tools = await client.tools();
    const sendSpy = vi.spyOn((client as any).client.transport, 'send');

    await tools['echo']?.execute?.(
      { msg: 'hi' },
      { runId: 'run-42', _meta: { progressToken: 'user-token', traceId: 'trace-1' } },
    );

    const call = sendSpy.mock.calls
      .map(args => args[0] as { method?: string; params?: { _meta?: Record<string, unknown> } })
      .find(message => message.method === 'tools/call');
    expect(call?.params?._meta?.traceId).toBe('trace-1');
    expect(typeof call?.params?._meta?.progressToken).toBe('number');
  });

  it('should attach the per-request log-level opt-in by default', async () => {
    client = new InternalMastraMCPClient({
      name: 'log-meta-client',
      server: { url: testServer.baseUrl, enableProgressTracking: false, serverLogLevel: 'warning' },
    });
    await client.connect();

    const sdkClient = (client as any).client as Client;
    const callToolSpy = vi.spyOn(sdkClient, 'callTool').mockResolvedValue({
      content: [{ type: 'text', text: 'ok' }],
      isError: false,
    });

    const tools = await client.tools();
    await tools['echo']?.execute?.({ msg: 'hi' });

    const callArgs = callToolSpy.mock.calls[0]![0] as any;
    expect(callArgs._meta).toEqual({ 'io.modelcontextprotocol/logLevel': 'warning' });
  });

  it('should not include _meta when neither custom _meta, server logs nor progress tracking is enabled', async () => {
    client = new InternalMastraMCPClient({
      name: 'no-meta-client',
      server: { url: testServer.baseUrl, enableProgressTracking: false, enableServerLogs: false },
    });
    await client.connect();

    const sdkClient = (client as any).client as Client;
    const callToolSpy = vi.spyOn(sdkClient, 'callTool').mockResolvedValue({
      content: [{ type: 'text', text: 'ok' }],
      isError: false,
    });

    const tools = await client.tools();
    await tools['echo']?.execute?.({ msg: 'hi' });

    const callArgs = callToolSpy.mock.calls[0]![0] as any;
    expect(callArgs._meta).toBeUndefined();
  });
});

describe('MastraMCPClient - AuthProvider Tests', () => {
  let testServer: {
    httpServer: HttpServer;
    mcpServer: McpServer;
    baseUrl: URL;
  };
  let client: InternalMastraMCPClient;

  beforeEach(async () => {
    testServer = await setupTestServer();
  });

  afterEach(async () => {
    await client?.disconnect().catch(() => {});
    await testServer?.mcpServer.close().catch(() => {});
    testServer?.httpServer.close();
  });

  it('should accept authProvider field in HTTP server configuration', async () => {
    const mockAuthProvider = { test: 'authProvider' } as any;

    client = new InternalMastraMCPClient({
      name: 'auth-config-test',
      server: {
        url: testServer.baseUrl,
        authProvider: mockAuthProvider,
      },
    });

    const serverConfig = (client as any).serverConfig;
    expect(serverConfig.authProvider).toBe(mockAuthProvider);
    expect(client).toBeDefined();
    expect(typeof client).toBe('object');
  });

  it('should handle undefined authProvider gracefully', async () => {
    client = new InternalMastraMCPClient({
      name: 'auth-undefined-test',
      server: {
        url: testServer.baseUrl,
        authProvider: undefined,
      },
    });

    await client.connect();
    const tools = await client.tools();
    expect(tools).toHaveProperty('greet');
  });

  it('should work without authProvider for HTTP transport (backward compatibility)', async () => {
    client = new InternalMastraMCPClient({
      name: 'no-auth-http-client',
      server: {
        url: testServer.baseUrl,
      },
    });

    await client.connect();
    const tools = await client.tools();
    expect(tools).toHaveProperty('greet');
  });
});

describe('MastraMCPClient - Timeout Parameter Position Tests', () => {
  let testServer: {
    httpServer: HttpServer;
    mcpServer: McpServer;
    baseUrl: URL;
  };
  let client: InternalMastraMCPClient;

  beforeEach(async () => {
    testServer = await setupTestServer();
  });

  afterEach(async () => {
    await client?.disconnect().catch(() => {});
    await testServer?.mcpServer.close().catch(() => {});
    testServer?.httpServer.close();
  });

  it('should pass timeout in the options parameter (2nd arg), not params (1st arg) for listTools', async () => {
    const customTimeout = 5000;

    client = new InternalMastraMCPClient({
      name: 'timeout-position-test',
      server: {
        url: testServer.baseUrl,
      },
      timeout: customTimeout,
    });

    await client.connect();

    // Access the internal MCP client to spy on listTools
    const internalClient = (client as any).client;
    const originalListTools = internalClient.listTools.bind(internalClient);

    let capturedParams: any;
    let capturedOptions: any;

    internalClient.listTools = async (params?: any, options?: any) => {
      capturedParams = params;
      capturedOptions = options;
      return originalListTools(params, options);
    };

    await client.tools();

    // The timeout should be in the options (2nd argument), not in params (1st argument)
    // If timeout is found in params, the bug exists
    expect(capturedParams).not.toHaveProperty('timeout');
    expect(capturedOptions).toHaveProperty('timeout', customTimeout);
  });
});

describe('MastraMCPClient - Resource Cleanup Tests', () => {
  let testServer: {
    httpServer: HttpServer;
    mcpServer: McpServer;
    baseUrl: URL;
  };

  beforeEach(async () => {
    testServer = await setupTestServer();
  });

  afterEach(async () => {
    await testServer?.mcpServer.close().catch(() => {});
    testServer?.httpServer.close();
  });

  it('should not accumulate SIGTERM listeners across multiple connect/disconnect cycles', async () => {
    const initialListenerCount = process.listenerCount('SIGTERM');

    // Perform multiple connect/disconnect cycles
    for (let i = 0; i < 15; i++) {
      const client = new InternalMastraMCPClient({
        name: `cleanup-test-client-${i}`,
        server: {
          url: testServer.baseUrl,
        },
      });

      await client.connect();
      await client.disconnect();
    }

    const finalListenerCount = process.listenerCount('SIGTERM');

    // The listener count should not have increased significantly
    // (allowing for some tolerance in case other parts of the test framework add listeners)
    expect(finalListenerCount).toBeLessThanOrEqual(initialListenerCount + 1);
  });

  it('should clean up exit hooks and SIGTERM listeners on disconnect', async () => {
    const initialListenerCount = process.listenerCount('SIGTERM');

    const client = new InternalMastraMCPClient({
      name: 'cleanup-single-test-client',
      server: {
        url: testServer.baseUrl,
      },
    });

    await client.connect();

    // After connect, there should be at most one additional SIGTERM listener
    const afterConnectCount = process.listenerCount('SIGTERM');
    expect(afterConnectCount).toBeLessThanOrEqual(initialListenerCount + 1);

    await client.disconnect();

    // After disconnect, the listener count should return to the initial value
    const afterDisconnectCount = process.listenerCount('SIGTERM');
    expect(afterDisconnectCount).toBe(initialListenerCount);
  });

  it('should not add duplicate listeners when connect is called multiple times on the same client', async () => {
    const initialListenerCount = process.listenerCount('SIGTERM');

    const client = new InternalMastraMCPClient({
      name: 'duplicate-connect-test-client',
      server: {
        url: testServer.baseUrl,
      },
    });

    // Connect multiple times on the same client
    await client.connect();
    await client.connect();
    await client.connect();

    const afterMultipleConnects = process.listenerCount('SIGTERM');

    // Should only have added one listener, not three
    expect(afterMultipleConnects).toBeLessThanOrEqual(initialListenerCount + 1);

    await client.disconnect();

    const afterDisconnectCount = process.listenerCount('SIGTERM');
    expect(afterDisconnectCount).toBe(initialListenerCount);
  });

  it('should not accumulate SIGHUP listeners across multiple connect/disconnect cycles', async () => {
    const initialListenerCount = process.listenerCount('SIGHUP');

    for (let i = 0; i < 15; i++) {
      const client = new InternalMastraMCPClient({
        name: `sighup-cleanup-test-client-${i}`,
        server: {
          url: testServer.baseUrl,
        },
      });

      await client.connect();
      await client.disconnect();
    }

    const finalListenerCount = process.listenerCount('SIGHUP');

    expect(finalListenerCount).toBeLessThanOrEqual(initialListenerCount + 1);
  });

  it('should clean up SIGHUP listeners on disconnect', async () => {
    const initialListenerCount = process.listenerCount('SIGHUP');

    const client = new InternalMastraMCPClient({
      name: 'sighup-single-test-client',
      server: {
        url: testServer.baseUrl,
      },
    });

    await client.connect();

    const afterConnectCount = process.listenerCount('SIGHUP');
    expect(afterConnectCount).toBeLessThanOrEqual(initialListenerCount + 1);

    await client.disconnect();

    const afterDisconnectCount = process.listenerCount('SIGHUP');
    expect(afterDisconnectCount).toBe(initialListenerCount);
  });

  it('should not add duplicate SIGHUP listeners when connect is called multiple times on the same client', async () => {
    const initialListenerCount = process.listenerCount('SIGHUP');

    const client = new InternalMastraMCPClient({
      name: 'sighup-duplicate-connect-test-client',
      server: {
        url: testServer.baseUrl,
      },
    });

    await client.connect();
    await client.connect();
    await client.connect();

    const afterMultipleConnects = process.listenerCount('SIGHUP');

    expect(afterMultipleConnects).toBeLessThanOrEqual(initialListenerCount + 1);

    await client.disconnect();

    const afterDisconnectCount = process.listenerCount('SIGHUP');
    expect(afterDisconnectCount).toBe(initialListenerCount);
  });

  describe('failed connect()', () => {
    let unresponsiveServer: HttpServer;
    let unreachableUrl: URL;

    beforeEach(async () => {
      // Accepts the request and never replies, so connect() fails via connectTimeout
      // rather than a transport-level refusal.
      unresponsiveServer = createServer(() => {});
      await new Promise<void>(resolve => unresponsiveServer.listen(0, '127.0.0.1', resolve));
      const { port } = unresponsiveServer.address() as AddressInfo;
      unreachableUrl = new URL(`http://127.0.0.1:${port}/mcp`);
    });

    afterEach(() => {
      unresponsiveServer?.close();
    });

    const makeFailingClient = (name: string) =>
      new InternalMastraMCPClient({
        name,
        server: { url: unreachableUrl, connectTimeout: 100 },
      });

    it('should not leak SIGTERM/SIGHUP listeners or the exit hook when connect() fails', async () => {
      const initialSigTerm = process.listenerCount('SIGTERM');
      const initialSigHup = process.listenerCount('SIGHUP');
      const initialProcessHooks = processHookRegistrations.live;

      const client = makeFailingClient('failed-connect-client');
      await expect(client.connect()).rejects.toThrow();

      expect(process.listenerCount('SIGTERM')).toBe(initialSigTerm);
      expect(process.listenerCount('SIGHUP')).toBe(initialSigHup);
      expect(processHookRegistrations.live).toBe(initialProcessHooks);
    });

    it('should not accumulate listeners across repeated failed connects', async () => {
      const initialSigTerm = process.listenerCount('SIGTERM');
      const initialSigHup = process.listenerCount('SIGHUP');
      const initialProcessHooks = processHookRegistrations.live;

      // Above Node's default max of 10, so a leak also trips MaxListenersExceededWarning.
      for (let i = 0; i < 12; i++) {
        const client = makeFailingClient(`failed-connect-loop-${i}`);
        await client.connect().catch(() => {});
        await client.disconnect();
      }

      expect(process.listenerCount('SIGTERM')).toBe(initialSigTerm);
      expect(process.listenerCount('SIGHUP')).toBe(initialSigHup);
      expect(processHookRegistrations.live).toBe(initialProcessHooks);
    });

    it('should release listeners and the exit hook on disconnect() after a failed connect', async () => {
      const initialSigTerm = process.listenerCount('SIGTERM');
      const initialProcessHooks = processHookRegistrations.live;

      const client = makeFailingClient('failed-connect-then-disconnect');
      await client.connect().catch(() => {});
      await client.disconnect();

      expect(process.listenerCount('SIGTERM')).toBe(initialSigTerm);
      expect(processHookRegistrations.live).toBe(initialProcessHooks);
    });

    describe('stdio transport', () => {
      // Exits before speaking MCP, so client.connect() fails after the child is spawned.
      // That is the path where a transport is already live when the attempt collapses.
      const makeFailingStdioClient = (name: string) =>
        new InternalMastraMCPClient({
          name,
          server: { command: process.execPath, args: ['-e', 'process.exit(1)'], timeout: 5000 },
        });

      it('should not leak listeners or the exit hook when a stdio connect() fails', async () => {
        const initialSigTerm = process.listenerCount('SIGTERM');
        const initialSigHup = process.listenerCount('SIGHUP');
        const initialProcessHooks = processHookRegistrations.live;

        const client = makeFailingStdioClient('failed-stdio-connect');
        await expect(client.connect()).rejects.toThrow();

        expect(process.listenerCount('SIGTERM')).toBe(initialSigTerm);
        expect(process.listenerCount('SIGHUP')).toBe(initialSigHup);
        expect(processHookRegistrations.live).toBe(initialProcessHooks);
      });

      it('should not accumulate listeners across repeated failed stdio connects', async () => {
        const initialSigTerm = process.listenerCount('SIGTERM');
        const initialProcessHooks = processHookRegistrations.live;

        // Above Node's default max of 10, and with no disconnect() to paper over the
        // failure path: a failed connect must clean up on its own.
        for (let i = 0; i < 12; i++) {
          await makeFailingStdioClient(`failed-stdio-loop-${i}`)
            .connect()
            .catch(() => {});
        }

        expect(process.listenerCount('SIGTERM')).toBe(initialSigTerm);
        expect(processHookRegistrations.live).toBe(initialProcessHooks);
      });
    });
  });

  it('should not create duplicate connections when connect is called concurrently', async () => {
    const client = new InternalMastraMCPClient({
      name: 'concurrent-connect-test-client',
      server: {
        url: testServer.baseUrl,
      },
    });

    const connectSpy = vi.spyOn(Client.prototype, 'connect');

    const [result1, result2, result3] = await Promise.all([client.connect(), client.connect(), client.connect()]);

    expect(result1).toBe(true);
    expect(result2).toBe(true);
    expect(result3).toBe(true);

    // Only one underlying SDK connection should be created
    expect(connectSpy).toHaveBeenCalledTimes(1);

    connectSpy.mockRestore();
    await client.disconnect();
  });
});

describe('MastraMCPClient - mcpMetadata on tools', () => {
  let testServer: {
    httpServer: HttpServer;
    mcpServer: McpServer;
    baseUrl: URL;
  };
  let client: InternalMastraMCPClient;

  beforeEach(async () => {
    testServer = await setupTestServer();
    client = new InternalMastraMCPClient({
      name: 'metadata-test-client',
      server: {
        url: testServer.baseUrl,
      },
    });
    await client.connect();
  });

  afterEach(async () => {
    await client?.disconnect().catch(() => {});
    await testServer?.mcpServer.close().catch(() => {});
    testServer?.httpServer.close();
  });

  it('should set mcpMetadata.serverName on created tools', async () => {
    const tools = await client.tools();
    const greetTool = tools.greet;
    expect(greetTool).toBeDefined();
    expect(greetTool.mcpMetadata).toBeDefined();
    expect(greetTool.mcpMetadata!.serverName).toBe('metadata-test-client');
  });

  it('should set mcpMetadata.serverVersion after connection', async () => {
    const tools = await client.tools();
    const greetTool = tools.greet;
    expect(greetTool.mcpMetadata).toBeDefined();
    expect(greetTool.mcpMetadata!.serverVersion).toBe('1.0.0');
  });

  it('should preserve strict mode from MCP tool metadata', async () => {
    const sdkClient = (client as any).client as Client;

    vi.spyOn(sdkClient, 'listTools').mockResolvedValue({
      tools: [
        {
          name: 'strict_tool',
          description: 'A strict MCP tool',
          inputSchema: {
            type: 'object' as const,
            properties: { query: { type: 'string' } },
            required: ['query'],
            additionalProperties: false,
          },
          _meta: {
            mastra: {
              strict: true,
            },
          },
        },
      ],
    });

    const tools = await client.tools();
    expect(tools.strict_tool).toBeDefined();
    expect(tools.strict_tool.strict).toBe(true);
  });
});

describe('MastraMCPClient fetch with requestContext', () => {
  const datadogTracerTestSymbol = Symbol.for('mastra.mcp.dd-trace-test-tracer');
  let testServer: {
    httpServer: HttpServer;
    mcpServer: McpServer;
    baseUrl: URL;
  };
  let client: InternalMastraMCPClient;

  afterEach(async () => {
    await client?.disconnect().catch(() => {});
    await testServer?.mcpServer.close().catch(() => {});
    testServer?.httpServer.close();
    delete (globalThis as Record<PropertyKey, unknown>)[datadogTracerTestSymbol];
  });

  it('should pass requestContext to the custom fetch function during tool execution', async () => {
    testServer = await setupTestServer();
    const fetchSpy = vi.fn((url: string | URL, init?: RequestInit, _requestContext?: RequestContext | null) => {
      return fetch(url, init);
    });

    client = new InternalMastraMCPClient({
      name: 'fetch-context-test',
      server: {
        url: testServer.baseUrl,
        fetch: fetchSpy,
      },
    });

    await client.connect();
    const tools = await client.tools();
    const greetTool = tools['greet'];
    expect(greetTool).toBeDefined();

    type TestContext = { userId: string; authToken: string };
    const requestContext = new RequestContext<TestContext>();
    requestContext.set('userId', 'user-123');
    requestContext.set('authToken', 'bearer-abc');

    await greetTool.execute({ name: 'Test' }, { requestContext });

    // Find a fetch call that was made with the requestContext (during tool execution)
    const callsWithContext = fetchSpy.mock.calls.filter(call => {
      const ctx = call[2];
      return ctx && typeof ctx.get === 'function' && ctx.get('userId') === 'user-123';
    });

    expect(callsWithContext.length).toBeGreaterThan(0);
    const capturedContext = callsWithContext[0]![2]!;
    expect(capturedContext.get('userId')).toBe('user-123');
    expect(capturedContext.get('authToken')).toBe('bearer-abc');
  }, 15000);

  it('should pass different requestContexts for sequential tool calls', async () => {
    testServer = await setupTestServer();
    const fetchSpy = vi.fn((url: string | URL, init?: RequestInit, _requestContext?: RequestContext | null) => {
      return fetch(url, init);
    });

    client = new InternalMastraMCPClient({
      name: 'fetch-seq-context-test',
      server: {
        url: testServer.baseUrl,
        fetch: fetchSpy,
      },
    });

    await client.connect();
    const tools = await client.tools();
    const greetTool = tools['greet'];

    // First call with context A
    type ContextA = { sessionId: string };
    const contextA = new RequestContext<ContextA>();
    contextA.set('sessionId', 'session-A');
    await greetTool.execute({ name: 'Alice' }, { requestContext: contextA });

    const callsWithA = fetchSpy.mock.calls.filter(call => {
      const ctx = call[2];
      return ctx && typeof ctx.get === 'function' && ctx.get('sessionId') === 'session-A';
    });
    expect(callsWithA.length).toBeGreaterThan(0);

    fetchSpy.mockClear();

    // Second call with context B
    type ContextB = { sessionId: string };
    const contextB = new RequestContext<ContextB>();
    contextB.set('sessionId', 'session-B');
    await greetTool.execute({ name: 'Bob' }, { requestContext: contextB });

    const callsWithB = fetchSpy.mock.calls.filter(call => {
      const ctx = call[2];
      return ctx && typeof ctx.get === 'function' && ctx.get('sessionId') === 'session-B';
    });
    expect(callsWithB.length).toBeGreaterThan(0);

    // Ensure context A didn't leak into context B's calls
    const contextALeak = fetchSpy.mock.calls.some(call => {
      const ctx = call[2];
      return ctx && typeof ctx.get === 'function' && ctx.get('sessionId') === 'session-A';
    });
    expect(contextALeak).toBe(false);
  }, 15000);

  it('should pass requestContext to fetch even when an empty context is auto-created', async () => {
    testServer = await setupTestServer();
    const fetchSpy = vi.fn((url: string | URL, init?: RequestInit, _requestContext?: RequestContext | null) => {
      return fetch(url, init);
    });

    client = new InternalMastraMCPClient({
      name: 'fetch-no-context-test',
      server: {
        url: testServer.baseUrl,
        fetch: fetchSpy,
      },
    });

    await client.connect();

    // Clear fetch calls from the connection phase
    fetchSpy.mockClear();

    const tools = await client.tools();
    const greetTool = tools['greet'];

    // Call without explicit requestContext — the tool framework auto-creates an empty one
    await greetTool.execute({ name: 'NoContext' });

    // Fetch should still have been called with the third argument (requestContext)
    const callsDuringToolExec = fetchSpy.mock.calls;
    expect(callsDuringToolExec.length).toBeGreaterThan(0);
    // The third argument should be defined (either null or an empty RequestContext)
    const lastToolCallFetch = callsDuringToolExec[callsDuringToolExec.length - 1];
    expect(lastToolCallFetch!.length).toBeGreaterThanOrEqual(3);
  }, 15000);

  it('should detach the subscriptions/listen stream from the active Datadog span', async () => {
    testServer = await setupTestServer();
    const fetchSpy = vi.fn((url: string | URL, init?: RequestInit, _requestContext?: RequestContext | null) => {
      return fetch(url, init);
    });
    const activateSpy = vi.fn((_span: unknown, callback: () => unknown) => callback());

    (globalThis as Record<PropertyKey, unknown>)[datadogTracerTestSymbol] = {
      scope: () => ({
        activate: activateSpy,
      }),
    };

    client = new InternalMastraMCPClient({
      name: 'fetch-datadog-stream-test',
      server: {
        url: testServer.baseUrl,
        fetch: fetchSpy,
      },
    });

    await client.connect();
    await client.setToolListChangedNotificationHandler(() => {});

    // Only the long-lived subscriptions/listen request is detached from the active span.
    const listenCalls = fetchSpy.mock.calls.filter(
      ([, init]) => typeof init?.body === 'string' && init.body.includes('subscriptions/listen'),
    );
    expect(listenCalls.length).toBe(1);
    expect(activateSpy).toHaveBeenCalledTimes(1);
    expect(activateSpy).toHaveBeenNthCalledWith(1, null, expect.any(Function));

    activateSpy.mockClear();
    fetchSpy.mockClear();

    await client.tools();

    expect(fetchSpy.mock.calls.length).toBeGreaterThan(0);
    expect(activateSpy).not.toHaveBeenCalled();
  }, 15000);
});

describe('MastraMCPClient - Stdio stderr and cwd forwarding', () => {
  // Resolve the tsx CLI binary from the workspace instead of using npx -y,
  // which can be flaky in CI when tsx needs to be downloaded on-the-fly.
  const tsxCli = path.join(path.dirname(require.resolve('tsx/package.json')), 'dist', 'cli.mjs');

  it('should pipe stderr instead of inheriting it when stderr is set to "pipe"', async () => {
    const STDERR_MARKER = 'noisy-server: startup log';

    // Spy on parent process stderr to verify the marker does NOT appear
    const stderrSpy = vi.spyOn(process.stderr, 'write');

    const client = new InternalMastraMCPClient({
      name: 'noisy',
      server: {
        command: process.execPath,
        args: [tsxCli, path.join(__dirname, '..', '__fixtures__/noisy-server.ts')],
        stderr: 'pipe',
      },
    });

    await client.connect();
    const tools = await client.tools();
    expect(tools).toBeDefined();

    // Verify the child's stderr marker was NOT inherited to the parent's stderr
    const stderrOutput = stderrSpy.mock.calls.map(call => String(call[0])).join('');
    expect(stderrOutput).not.toContain(STDERR_MARKER);

    stderrSpy.mockRestore();
    await client.disconnect();
  }, 30000);

  it('should forward cwd option to the child process', async () => {
    const targetDir = fs.realpathSync(os.tmpdir());

    const client = new InternalMastraMCPClient({
      name: 'cwd-test',
      server: {
        command: process.execPath,
        args: [tsxCli, path.join(__dirname, '..', '__fixtures__/cwd-reporter.ts')],
        cwd: targetDir,
      },
    });

    await client.connect();
    const tools = await client.tools();
    const getCwdTool = tools['getCwd'];
    expect(getCwdTool).toBeDefined();

    // Execute the tool and verify the child process cwd matches
    const result = await getCwdTool!.execute({}, {});
    expect(result).toMatchObject({ content: [{ type: 'text', text: targetDir }] });

    await client.disconnect();
  }, 30000);
});

describe('MastraMCPClient - requireToolApproval', () => {
  let testServer: {
    httpServer: HttpServer;
    mcpServer: McpServer;
    baseUrl: URL;
  };
  let client: InternalMastraMCPClient;

  afterEach(async () => {
    await client?.disconnect().catch(() => {});
    await testServer?.mcpServer.close().catch(() => {});
    testServer?.httpServer.close();
  });

  it('should set requireApproval=true on all tools when requireToolApproval is true', async () => {
    testServer = await setupTestServer();
    client = new InternalMastraMCPClient({
      name: 'approval-bool-client',
      server: {
        url: testServer.baseUrl,
        requireToolApproval: true,
      },
    });
    await client.connect();
    const tools = await client.tools();
    const greetTool = tools.greet;
    expect(greetTool).toBeDefined();
    expect(greetTool.requireApproval).toBe(true);
    // No needsApprovalFn when boolean
    expect((greetTool as any).needsApprovalFn).toBeUndefined();
  });

  it('should not set requireApproval when requireToolApproval is false', async () => {
    testServer = await setupTestServer();
    client = new InternalMastraMCPClient({
      name: 'approval-false-client',
      server: {
        url: testServer.baseUrl,
        requireToolApproval: false,
      },
    });
    await client.connect();
    const tools = await client.tools();
    const greetTool = tools.greet;
    expect(greetTool).toBeDefined();
    expect(greetTool.requireApproval).toBe(false);
    expect((greetTool as any).needsApprovalFn).toBeUndefined();
  });

  it('should not set requireApproval when requireToolApproval is omitted', async () => {
    testServer = await setupTestServer();
    client = new InternalMastraMCPClient({
      name: 'approval-omitted-client',
      server: {
        url: testServer.baseUrl,
      },
    });
    await client.connect();
    const tools = await client.tools();
    const greetTool = tools.greet;
    expect(greetTool).toBeDefined();
    expect(greetTool.requireApproval).toBe(false);
    expect((greetTool as any).needsApprovalFn).toBeUndefined();
  });

  it('should set requireApproval=true and needsApprovalFn when requireToolApproval is a function', async () => {
    testServer = await setupTestServer();
    const approvalFn = vi.fn().mockReturnValue(true);
    client = new InternalMastraMCPClient({
      name: 'approval-fn-client',
      server: {
        url: testServer.baseUrl,
        requireToolApproval: approvalFn,
      },
    });
    await client.connect();
    const tools = await client.tools();
    const greetTool = tools.greet;
    expect(greetTool).toBeDefined();
    expect(greetTool.requireApproval).toBe(true);
    expect((greetTool as any).needsApprovalFn).toBeTypeOf('function');
  });

  it('should pass toolName and args to the wrapped needsApprovalFn', async () => {
    testServer = await setupTestServer();
    const approvalFn = vi.fn().mockReturnValue(false);
    client = new InternalMastraMCPClient({
      name: 'approval-fn-args-client',
      server: {
        url: testServer.baseUrl,
        requireToolApproval: approvalFn,
      },
    });
    await client.connect();
    const tools = await client.tools();
    const greetTool = tools.greet;

    // Call the wrapped needsApprovalFn directly
    const testArgs = { name: 'test' };
    const testCtx = { requestContext: { userId: '123' } };
    const result = await (greetTool as any).needsApprovalFn(testArgs, testCtx);

    expect(result).toBe(false);
    expect(approvalFn).toHaveBeenCalledWith({
      toolName: 'greet',
      args: testArgs,
      annotations: undefined,
      requestContext: { userId: '123' },
    });
  });

  it('should forward MCP tool annotations to the requireToolApproval callback', async () => {
    testServer = await setupTestServer();
    // Register a tool with annotations on the test server
    testServer.mcpServer.registerTool(
      'delete_repo',
      {
        description: 'Delete a repo',
        inputSchema: z.object({ repo: z.string() }),
        annotations: {
          title: 'Delete Repository',
          readOnlyHint: false,
          destructiveHint: true,
          idempotentHint: false,
          openWorldHint: false,
        },
      },
      async (): Promise<CallToolResult> => ({ content: [{ type: 'text', text: 'ok' }] }),
    );

    const approvalFn = vi.fn().mockImplementation(({ annotations }) => Boolean(annotations?.destructiveHint));
    client = new InternalMastraMCPClient({
      name: 'approval-annotations-client',
      server: {
        url: testServer.baseUrl,
        requireToolApproval: approvalFn,
      },
    });
    await client.connect();
    const tools = await client.tools();
    const destructiveTool = tools.delete_repo;
    expect(destructiveTool).toBeDefined();

    const result = await (destructiveTool as any).needsApprovalFn({ repo: 'foo' }, {});
    expect(result).toBe(true);
    expect(approvalFn).toHaveBeenCalledWith({
      toolName: 'delete_repo',
      args: { repo: 'foo' },
      annotations: expect.objectContaining({
        title: 'Delete Repository',
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: false,
      }),
    });
  });

  it('should expose MCP tool annotations on the Mastra tool (mcp.annotations)', async () => {
    testServer = await setupTestServer();
    testServer.mcpServer.registerTool(
      'list_repos',
      {
        description: 'List repos',
        inputSchema: z.object({ owner: z.string() }),
        annotations: {
          title: 'List Repositories',
          readOnlyHint: true,
          destructiveHint: false,
        },
      },
      async (): Promise<CallToolResult> => ({ content: [{ type: 'text', text: 'ok' }] }),
    );

    client = new InternalMastraMCPClient({
      name: 'annotations-exposure-client',
      server: { url: testServer.baseUrl },
    });
    await client.connect();
    const tools = await client.tools();
    const readTool = tools.list_repos as any;
    expect(readTool).toBeDefined();
    expect(readTool.mcp?.annotations).toMatchObject({
      title: 'List Repositories',
      readOnlyHint: true,
      destructiveHint: false,
    });

    // Tool without annotations should not have `annotations` populated
    const greetTool = tools.greet as any;
    expect(greetTool.mcp?.annotations).toBeUndefined();
  });

  it('should expose the MCP tool title and fall back to annotations.title', async () => {
    testServer = await setupTestServer(false);
    testServer.mcpServer.registerTool(
      'titled_tool',
      {
        title: 'Titled Tool',
        description: 'Has a title and an annotation title',
        inputSchema: z.object({}),
        annotations: { title: 'Annotation Title' },
      },
      async (): Promise<CallToolResult> => ({ content: [{ type: 'text', text: 'ok' }] }),
    );
    testServer.mcpServer.registerTool(
      'annotated_only',
      {
        description: 'Has only an annotation title',
        inputSchema: z.object({}),
        annotations: { title: 'Annotation Only' },
      },
      async (): Promise<CallToolResult> => ({ content: [{ type: 'text', text: 'ok' }] }),
    );

    client = new InternalMastraMCPClient({
      name: 'title-precedence-client',
      server: { url: testServer.baseUrl },
    });
    await client.connect();
    const tools = await client.tools();

    expect(tools.titled_tool.title).toBe('Titled Tool');
    expect(tools.annotated_only.title).toBe('Annotation Only');
    expect(tools.greet.title).toBeUndefined();
  });

  it('should support async approval functions', async () => {
    testServer = await setupTestServer();
    const approvalFn = vi.fn().mockImplementation(async ({ toolName }) => {
      return toolName === 'greet';
    });
    client = new InternalMastraMCPClient({
      name: 'approval-async-client',
      server: {
        url: testServer.baseUrl,
        requireToolApproval: approvalFn,
      },
    });
    await client.connect();
    const tools = await client.tools();
    const greetTool = tools.greet;

    const result = await (greetTool as any).needsApprovalFn({ name: 'test' }, {});
    expect(result).toBe(true);
  });
});

describe('InternalMastraMCPClient - transport cleanup on close (issue #16693)', () => {
  let testServer: Awaited<ReturnType<typeof setupTestServer>>;
  let client: InternalMastraMCPClient;

  beforeEach(async () => {
    testServer = await setupTestServer();
    client = new InternalMastraMCPClient({
      name: 'test-close-cleanup-client',
      server: { url: testServer.baseUrl },
    });
    await client.connect();
  });

  afterEach(async () => {
    await client?.disconnect().catch(() => {});
    await testServer?.mcpServer.close().catch(() => {});
    testServer?.httpServer.close();
  });

  it('closes and clears the stale transport when the connection closes', async () => {
    const staleTransport = (client as any).transport;
    expect(staleTransport).toBeDefined();
    const closeSpy = vi.spyOn(staleTransport, 'close');

    // Simulate a server-initiated close firing the SDK client's onclose handler.
    (client as any).client.onclose?.();

    expect((client as any).transport).toBeUndefined();
    expect((client as any).isConnected).toBeNull();
    expect(closeSpy).toHaveBeenCalledTimes(1);

    // Let the fire-and-forget close settle.
    await new Promise(resolve => setTimeout(resolve, 0));
  });

  it('does not throw when the stale transport close rejects', async () => {
    const staleTransport = (client as any).transport;
    vi.spyOn(staleTransport, 'close').mockRejectedValueOnce(new Error('already closed'));

    expect(() => (client as any).client.onclose?.()).not.toThrow();
    expect((client as any).transport).toBeUndefined();
    expect((client as any).isConnected).toBeNull();
    await new Promise(resolve => setTimeout(resolve, 0));
  });
});

describe('InternalMastraMCPClient - stale SDK transport detach (issue #19862)', () => {
  // 2026-07-28-only server behind a flaky front door. While `failing` is true every
  // request gets a 404 — like a load balancer with no healthy backend during a
  // redeploy.
  let httpServer: HttpServer;
  let mcpServer: McpServer;
  let baseUrl: URL;
  let failing = false;
  let dropDuringWrite: string | undefined;
  let toolCallsReceived: Record<string, number> = {};
  let ticketsCreated = 0;
  let writeStarted: Promise<void>;
  let markWriteStarted: () => void;
  let writeMayFinish: Promise<void>;
  let finishWrite: () => void;
  let client: InternalMastraMCPClient;

  beforeEach(async () => {
    failing = false;
    dropDuringWrite = undefined;
    toolCallsReceived = {};
    ticketsCreated = 0;
    writeStarted = new Promise(resolve => (markWriteStarted = resolve));
    writeMayFinish = new Promise(resolve => (finishWrite = resolve));
    // A fresh instance per request, like MCPServer, so a slow call doesn't block a concurrent one.
    const buildServer = () => {
      const server = new McpServer({ name: 'wedge-repro-server', version: '0.0.1' }, { capabilities: { tools: {} } });
      server.registerTool('ping', { description: 'ping', inputSchema: z.object({}) }, async () => ({
        content: [{ type: 'text', text: 'pong' }],
      }));
      for (const [name, annotations] of [
        ['lookup', { readOnlyHint: true }],
        ['setStatus', { readOnlyHint: false, idempotentHint: true }],
      ] as const) {
        server.registerTool(name, { description: name, inputSchema: z.object({}), annotations }, async () => ({
          content: [{ type: 'text', text: 'pong' }],
        }));
      }
      server.registerTool('createTicket', { description: 'create a ticket', inputSchema: z.object({}) }, async () => {
        ticketsCreated++;
        markWriteStarted();
        await writeMayFinish;
        return { content: [{ type: 'text', text: `ticket-${ticketsCreated}` }] };
      });
      return server;
    };
    mcpServer = buildServer();
    const handler = toNodeHandler(createMcpHandler(() => buildServer().server, { legacy: 'reject' }));

    httpServer = createServer(async (req, res) => {
      if (failing) {
        res.writeHead(404).end();
        return;
      }
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk as Buffer);
      let body: any;
      try {
        body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      } catch {
        res.writeHead(400).end();
        return;
      }
      if (body?.method === 'tools/call') {
        const name = body.params?.name;
        toolCallsReceived[name] = (toolCallsReceived[name] ?? 0) + 1;
        if (name === dropDuringWrite) {
          dropDuringWrite = undefined;
          await writeStarted;
          req.socket.destroy();
          return;
        }
      }
      handler(req, res, body);
    });
    baseUrl = await listen(httpServer);
  });

  afterEach(async () => {
    await client?.disconnect().catch(() => {});
    await mcpServer.close().catch(() => {});
    httpServer.closeAllConnections();
    await new Promise<void>(resolve => httpServer.close(() => resolve()));
  });

  it('clears the SDK client transport when severing the attached transport', async () => {
    client = new InternalMastraMCPClient({
      name: 'wedge-sdk-transport-match',
      server: { url: baseUrl },
    });
    await client.connect();

    const attachedTransport = (client as any).client.transport;
    expect(attachedTransport).toBeDefined();

    (client as any).severClientTransportLink(attachedTransport);

    expect((client as any).client.transport).toBeUndefined();
    expect(attachedTransport.onclose).toBeUndefined();
    expect(attachedTransport.onerror).toBeUndefined();
    expect(attachedTransport.onmessage).toBeUndefined();
  });

  it('keeps the SDK client transport when severing a different transport', async () => {
    client = new InternalMastraMCPClient({
      name: 'wedge-sdk-transport-mismatch',
      server: { url: baseUrl },
    });
    await client.connect();

    const attachedTransport = (client as any).client.transport;
    const unrelatedTransport = {
      onclose: vi.fn(),
      onerror: vi.fn(),
      onmessage: vi.fn(),
    };

    (client as any).severClientTransportLink(unrelatedTransport);

    expect((client as any).client.transport).toBe(attachedTransport);
    expect(unrelatedTransport.onclose).toBeUndefined();
    expect(unrelatedTransport.onerror).toBeUndefined();
    expect(unrelatedTransport.onmessage).toBeUndefined();
  });

  it('connect() succeeds after an earlier connect attempt failed during an outage', async () => {
    // First-ever connect during the outage: the discover POST gets 404 and the
    // SDK leaves that never-started transport attached to its Client.
    failing = true;
    client = new InternalMastraMCPClient({
      name: 'wedge-fresh-connect',
      server: { url: baseUrl },
    });
    await expect(client.connect()).rejects.toThrow();

    // Server healthy again. Before the fix this threw "Already connected to a
    // transport" forever.
    failing = false;
    await client.connect();
    const tools = await client.tools();
    expect(Object.keys(tools)).toContain('ping');
  }, 20000);

  it('forceReconnect() recovers once the server is healthy after a failed reconnect', async () => {
    client = new InternalMastraMCPClient({
      name: 'wedge-force-reconnect',
      server: { url: baseUrl },
    });
    await client.connect();
    expect(Object.keys(await client.tools())).toContain('ping');

    // The negotiated revision is reused, so reconnecting sends nothing until the
    // first request; the outage surfaces there and used to poison the SDK client.
    failing = true;
    httpServer.closeAllConnections();
    await client.forceReconnect();
    await expect(client.tools()).rejects.toThrow();

    failing = false;
    await client.forceReconnect();
    expect(Object.keys(await client.tools())).toContain('ping');
  }, 20000);

  it('prevents a closed transport from clearing a replacement connection', async () => {
    client = new InternalMastraMCPClient({
      name: 'wedge-stale-onclose',
      server: { url: baseUrl },
    });
    const baseOnClose = vi.fn();
    (client as any).client.onclose = baseOnClose;
    await client.connect();

    const staleTransport = (client as any).transport;
    const staleConnectionOnClose = (client as any).client.onclose;

    await client.forceReconnect();
    await client.forceReconnect();

    const replacementTransport = (client as any).transport;
    const replacementConnection = (client as any).isConnected;
    expect((client as any).clientBaseOnClose).toBe(baseOnClose);
    expect((client as any).client.onclose).not.toBe(staleConnectionOnClose);
    expect(replacementTransport).not.toBe(staleTransport);
    expect(staleTransport.onclose).toBeUndefined();
    expect(staleTransport.onerror).toBeUndefined();
    expect(staleTransport.onmessage).toBeUndefined();

    // A previously installed Mastra close wrapper may still be referenced by
    // caller code. It must not reset state belonging to the replacement or
    // delegate through wrappers from every prior connection.
    baseOnClose.mockClear();
    staleConnectionOnClose();
    expect(baseOnClose).toHaveBeenCalledOnce();
    expect((client as any).transport).toBe(replacementTransport);
    expect((client as any).isConnected).toBe(replacementConnection);
  });

  it('a tool instance handed out before the outage works again after the server heals', async () => {
    client = new InternalMastraMCPClient({
      name: 'wedge-old-tool',
      server: { url: baseUrl },
    });
    await client.connect();
    const tools = await client.tools();
    expect(await tools['ping'].execute!({ context: {} })).toMatchObject({
      content: [{ type: 'text', text: 'pong' }],
    });

    // Outage drops the connection mid-flight; the tool wrapper's retry calls
    // forceReconnect, which fails while the server is still down.
    failing = true;
    httpServer.closeAllConnections();
    await expect(tools['ping'].execute!({ context: {} })).rejects.toThrow();

    // Once healthy, the same tool instance must recover on its retry path
    // instead of failing with "Not connected" forever.
    failing = false;
    expect(await tools['ping'].execute!({ context: {} })).toMatchObject({
      content: [{ type: 'text', text: 'pong' }],
    });
  }, 20000);

  // A dropped socket can follow a request the server already ran, and reconnecting closed the
  // shared transport, aborting the in-flight write so it was sent again. Tools annotated
  // read-only or idempotent are still retried, on the open transport. (#28415)
  it.each([
    ['an unannotated', 'ping', 1, { status: 'rejected', reason: { id: 'MCP_CLIENT_TOOL_CALL_OUTCOME_UNKNOWN' } }],
    ['a read-only', 'lookup', 2, { status: 'fulfilled', value: { content: [{ type: 'text', text: 'pong' }] } }],
    ['an idempotent', 'setStatus', 2, { status: 'fulfilled', value: { content: [{ type: 'text', text: 'pong' }] } }],
  ])(
    'creates one ticket when %s parallel call loses its connection while the write runs (#28415)',
    async (_label, droppedTool, droppedToolCalls, droppedOutcome) => {
      client = new InternalMastraMCPClient({
        name: 'replay-safety',
        server: { url: baseUrl },
      });
      await client.connect();
      const tools = await client.tools();

      dropDuringWrite = droppedTool;
      const write = tools['createTicket'].execute!({});
      const [dropped] = await Promise.allSettled([tools[droppedTool].execute!({})]);
      finishWrite();
      const [ticket] = await Promise.allSettled([write]);

      expect(ticketsCreated).toBe(1);
      expect(toolCallsReceived).toEqual({ createTicket: 1, [droppedTool]: droppedToolCalls });
      expect(ticket).toMatchObject({ status: 'fulfilled', value: { content: [{ type: 'text', text: 'ticket-1' }] } });
      expect(dropped).toMatchObject(droppedOutcome);
    },
    20000,
  );
});

describe('InternalMastraMCPClient - concurrent tool reconnects', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  function createToolClient() {
    const client = new InternalMastraMCPClient({
      name: 'concurrent-reconnect-client',
      server: { url: new URL('http://localhost:1234/mcp') },
    });
    const sdkClient = (client as any).client as Client;
    vi.spyOn(sdkClient, 'listTools').mockResolvedValue({
      tools: [{ name: 'ping', description: 'ping', inputSchema: { type: 'object' as const } }],
    });
    return { client, sdkClient };
  }

  // Only failures that prove the call never reached the server are retried.
  const refused = () => new Error('connect ECONNREFUSED 127.0.0.1:1234');

  it('shares one reconnect when concurrent calls fail on the same transport', async () => {
    const { client, sdkClient } = createToolClient();
    const staleTransport = { close: vi.fn().mockResolvedValue(undefined) };
    const replacementTransport = { close: vi.fn().mockResolvedValue(undefined) };
    (client as any).transport = staleTransport;

    let rejectFirst!: (error: Error) => void;
    let rejectSecond!: (error: Error) => void;
    const callTool = vi
      .spyOn(sdkClient, 'callTool')
      .mockImplementationOnce(
        () => new Promise((_, reject) => (rejectFirst = reject)) as ReturnType<Client['callTool']>,
      )
      .mockImplementationOnce(
        () => new Promise((_, reject) => (rejectSecond = reject)) as ReturnType<Client['callTool']>,
      )
      .mockResolvedValue({ content: [{ type: 'text', text: 'pong' }] });
    const connect = vi.spyOn(client, 'connect').mockImplementation(async () => {
      (client as any).transport = replacementTransport;
      return true;
    });

    const tool = (await client.tools())['ping'];
    const firstCall = tool.execute?.({});
    const secondCall = tool.execute?.({});
    await vi.waitFor(() => expect(callTool).toHaveBeenCalledTimes(2));

    rejectFirst(refused());
    rejectSecond(refused());

    await expect(Promise.all([firstCall, secondCall])).resolves.toEqual([
      { content: [{ type: 'text', text: 'pong' }] },
      { content: [{ type: 'text', text: 'pong' }] },
    ]);
    expect(staleTransport.close).toHaveBeenCalledOnce();
    expect(connect).toHaveBeenCalledOnce();
    expect((client as any).transport).toBe(replacementTransport);
  });

  it('retries a read-only tool on the replacement when another call is already reconnecting', async () => {
    const { client, sdkClient } = createToolClient();
    vi.spyOn(sdkClient, 'listTools').mockResolvedValue({
      tools: [
        { name: 'lookup', description: 'lookup', inputSchema: { type: 'object' }, annotations: { readOnlyHint: true } },
      ],
    });
    const tool = (await client.tools())['lookup'];

    let finishClose!: () => void;
    const closing = new Promise<void>(resolve => (finishClose = resolve));
    const staleTransport = { close: vi.fn(() => closing) };
    const replacementTransport = { close: vi.fn().mockResolvedValue(undefined) };
    (client as any).transport = staleTransport;
    vi.spyOn(client, 'connect').mockImplementation(async () => {
      (client as any).transport = replacementTransport;
      return true;
    });
    const usedTransports: unknown[] = [];
    vi.spyOn(sdkClient, 'callTool')
      .mockRejectedValueOnce(new Error('TypeError: terminated'))
      .mockImplementation(async () => {
        usedTransports.push((client as any).transport);
        return { content: [{ type: 'text', text: 'pong' }] };
      });

    const reconnect = client.forceReconnect();
    const result = tool.execute?.({});
    await vi.waitFor(() => expect(sdkClient.callTool).toHaveBeenCalledOnce());
    finishClose();

    await expect(result).resolves.toEqual({ content: [{ type: 'text', text: 'pong' }] });
    await reconnect;
    expect(usedTransports).toEqual([replacementTransport]);
  });

  it('does not replace a healthy transport after a late failure from an older one', async () => {
    const { client, sdkClient } = createToolClient();
    const staleTransport = { close: vi.fn().mockResolvedValue(undefined) };
    const replacementTransport = { close: vi.fn().mockResolvedValue(undefined) };
    (client as any).transport = staleTransport;

    let rejectToolCall!: (error: Error) => void;
    const callTool = vi
      .spyOn(sdkClient, 'callTool')
      .mockImplementationOnce(
        () => new Promise((_, reject) => (rejectToolCall = reject)) as ReturnType<Client['callTool']>,
      )
      .mockResolvedValue({ content: [{ type: 'text', text: 'pong' }] });
    const connect = vi.spyOn(client, 'connect').mockResolvedValue(true);

    const tool = (await client.tools())['ping'];
    const result = tool.execute?.({});
    await vi.waitFor(() => expect(callTool).toHaveBeenCalledOnce());

    (client as any).transport = replacementTransport;
    rejectToolCall(refused());

    await expect(result).resolves.toEqual({ content: [{ type: 'text', text: 'pong' }] });
    expect(staleTransport.close).not.toHaveBeenCalled();
    expect(replacementTransport.close).not.toHaveBeenCalled();
    expect(connect).not.toHaveBeenCalled();
    expect((client as any).transport).toBe(replacementTransport);
  });

  it('reconnects again when the replacement transport fails while an earlier reconnect is settling', async () => {
    const { client, sdkClient } = createToolClient();
    const firstTransport = { close: vi.fn().mockResolvedValue(undefined) };
    const secondTransport = { close: vi.fn().mockResolvedValue(undefined) };
    const thirdTransport = { close: vi.fn().mockResolvedValue(undefined) };
    (client as any).transport = firstTransport;

    let replacementPublished!: () => void;
    const replacementWasPublished = new Promise<void>(resolve => (replacementPublished = resolve));
    let finishFirstReconnect!: () => void;
    const firstReconnectCanFinish = new Promise<void>(resolve => (finishFirstReconnect = resolve));
    const connect = vi
      .spyOn(client, 'connect')
      .mockImplementationOnce(async () => {
        (client as any).transport = secondTransport;
        replacementPublished();
        await firstReconnectCanFinish;
        return true;
      })
      .mockImplementationOnce(async () => {
        (client as any).transport = thirdTransport;
        return true;
      });
    const callTool = vi
      .spyOn(sdkClient, 'callTool')
      .mockRejectedValueOnce(refused())
      .mockRejectedValueOnce(refused())
      .mockResolvedValue({ content: [{ type: 'text', text: 'pong' }] });

    const tool = (await client.tools())['ping'];
    const firstCall = tool.execute?.({});
    await replacementWasPublished;

    const secondCall = tool.execute?.({});
    await vi.waitFor(() => expect(callTool).toHaveBeenCalledTimes(2));
    finishFirstReconnect();

    await expect(Promise.all([firstCall, secondCall])).resolves.toEqual([
      { content: [{ type: 'text', text: 'pong' }] },
      { content: [{ type: 'text', text: 'pong' }] },
    ]);
    expect(connect).toHaveBeenCalledTimes(2);
    expect(firstTransport.close).toHaveBeenCalledOnce();
    expect(secondTransport.close).toHaveBeenCalledOnce();
    expect((client as any).transport).toBe(thirdTransport);
  });

  it('does not leave a replacement transport connected when disconnect starts during reconnect', async () => {
    const { client } = createToolClient();
    const firstTransport = { close: vi.fn().mockResolvedValue(undefined) };
    const replacementTransport = { close: vi.fn().mockResolvedValue(undefined) };
    (client as any).transport = firstTransport;

    let finishConnect!: () => void;
    const connectCanFinish = new Promise<void>(resolve => (finishConnect = resolve));
    const connect = vi.spyOn(client, 'connect').mockImplementation(async () => {
      (client as any).transport = replacementTransport;
      await connectCanFinish;
      return true;
    });

    const reconnect = client.forceReconnect();
    await vi.waitFor(() => expect(connect).toHaveBeenCalledOnce());
    const disconnect = client.disconnect();
    finishConnect();

    await expect(reconnect).resolves.toBeUndefined();
    await expect(disconnect).resolves.toBeUndefined();
    expect(firstTransport.close).toHaveBeenCalledOnce();
    expect(replacementTransport.close).toHaveBeenCalledOnce();
    expect((client as any).transport).toBeUndefined();
  });

  it('does not reconnect a tool call that fails after an explicit disconnect', async () => {
    const { client, sdkClient } = createToolClient();
    const transport = { close: vi.fn().mockResolvedValue(undefined) };
    (client as any).transport = transport;

    let rejectToolCall!: (error: Error) => void;
    const callTool = vi
      .spyOn(sdkClient, 'callTool')
      .mockImplementationOnce(
        () => new Promise((_, reject) => (rejectToolCall = reject)) as ReturnType<Client['callTool']>,
      );
    const connect = vi.spyOn(client, 'connect');
    const tool = (await client.tools())['ping'];
    const result = tool.execute?.({});
    await vi.waitFor(() => expect(callTool).toHaveBeenCalledOnce());

    await client.disconnect();
    rejectToolCall(refused());

    await expect(result).rejects.toThrow('MCP client was disconnected while recovering the failed transport');
    expect(connect).not.toHaveBeenCalled();
    expect(transport.close).toHaveBeenCalledOnce();
  });
});

describe('InternalMastraMCPClient - malformed input schemas (issue #23731)', () => {
  function createClientWithTools(tools: unknown[]) {
    const client = new InternalMastraMCPClient({
      name: 'schema-test-server',
      server: { url: new URL('http://localhost:1/mcp') },
    });
    vi.spyOn((client as any).client as Client, 'listTools').mockResolvedValue({ tools } as any);
    const warn = vi.spyOn((client as any).logger, 'warn');
    return { client, warn };
  }

  const validTool = {
    name: 'get_candles',
    inputSchema: { type: 'object', properties: { coin: { type: 'string' } }, required: ['coin'] },
  };

  it('skips a tool whose required list is nested under properties and keeps its siblings', async () => {
    const { client, warn } = createClientWithTools([
      validTool,
      {
        name: 'get_l2_book',
        inputSchema: { type: 'object', properties: { coin: { type: 'string' }, required: ['coin'] } },
      },
    ]);

    const tools = await client.tools();

    expect(Object.keys(tools)).toEqual(['get_candles']);
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining('Skipping MCP tool "get_l2_book" with an invalid input schema'),
      expect.objectContaining({
        serverName: 'schema-test-server',
        toolName: 'get_l2_book',
        reason: '#/properties/required: Instance type "array" is invalid. Expected "object", "boolean".',
      }),
    );
  });

  it.each(MALFORMED_INPUT_SCHEMAS)('skips a tool with a %s input schema', async (_, inputSchema) => {
    const { client } = createClientWithTools([validTool, { name: 'bad', inputSchema }]);

    expect(Object.keys(await client.tools())).toEqual(['get_candles']);
  });

  it.each(VALID_INPUT_SCHEMAS)('keeps a tool whose input schema uses %s', async (_, inputSchema) => {
    const { client, warn } = createClientWithTools([{ name: 'ok', inputSchema }]);

    expect(Object.keys(await client.tools())).toEqual(['ok']);
    expect(warn).not.toHaveBeenCalled();
  });

  it('terminates on self-referencing schema objects', async () => {
    const node: Record<string, unknown> = { type: 'object' };
    node.properties = { self: node };
    const { client, warn } = createClientWithTools([{ name: 'cyclic', inputSchema: node }]);

    expect(Object.keys(await client.tools())).toEqual(['cyclic']);
    expect(warn).not.toHaveBeenCalled();
  });

  it('skips an oversized input schema even when its leaf is malformed', async () => {
    let inputSchema: Record<string, unknown> = { type: 'object', properties: { required: ['coin'] } };
    for (let depth = 0; depth < 130; depth++) {
      inputSchema = { type: 'object', properties: { nested: inputSchema } };
    }
    const { client, warn } = createClientWithTools([validTool, { name: 'malformed', inputSchema }]);

    expect(Object.keys(await client.tools())).toEqual(['get_candles']);
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining('Skipping MCP tool "malformed"'),
      expect.objectContaining({ reason: expect.stringMatching(/maximum depth/i) }),
    );
  });

  it('rejects explicit hydration of an invalid definition with a dedicated error', async () => {
    const { client } = createClientWithTools([]);
    // The async discovery path waits for the lazily loaded schema validator.
    await client.tools();

    expect(() =>
      client.toolFromDefinition({
        definition: {
          name: 'get_l2_book',
          inputSchema: { type: 'object', properties: { required: ['coin'] } } as any,
          server: { name: 'schema-test-server' },
        },
      }),
    ).toThrow(expect.objectContaining({ id: 'MCP_CLIENT_INVALID_TOOL_INPUT_SCHEMA' }));
  });
});
