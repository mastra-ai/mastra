import { copyFile, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { Server as HttpServer } from 'node:http';
import { createRequire } from 'node:module';
import type { AddressInfo } from 'node:net';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { LLMock } from '@copilotkit/aimock';
import { prepareFsAgentsEntry, writeFsAgentsEntry } from '@mastra/deployer/build';
import { toNodeHandler } from '@modelcontextprotocol/node';
import { Server, createMcpHandler } from '@modelcontextprotocol/server';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { unstable_dev } from 'wrangler';
import type { Unstable_DevWorker } from 'wrangler';

import { CloudflareDeployer } from './index.js';

// Cloudflare Workers forbid code generation from strings while handling a request, and Ajv compiles every
// JSON Schema with `new Function`. Before the fix every JSON Schema validation in a Worker failed with
// "Code generation from strings disallowed for this context", valid input included (#14503).
// The fix: `@mastra/schema-compat/validation-runtime` and the MCP SDK's default validator both have a
// `workerd` export condition that selects an interpreter. Wrangler resolves it on its own (first suite,
// which bundles a hand-written Worker). The deployer's Rollup build resolves browser conditions, so
// `CloudflareDeployer` aliases the schema-compat runtime itself (second suite, the `mastra build` steps).
const CODEGEN_ERROR = 'Code generation from strings disallowed';

type Issue = { message: string; path?: PropertyKey[] };
type Captured<T> = { output: T; warnings: string[]; errors: string[]; crashed?: string };
type Validation = { isPromise: boolean; result: { value?: unknown; issues?: Issue[] } };

const fixture = join(import.meta.dirname, '__tests__', 'fixtures', 'json-schema-worker', 'index.ts');

/** A real MCP server in Node, speaking the wire protocol, so the Worker's MCPClient validates real responses. */
function startMcpServer(): Promise<HttpServer> {
  const createMcpServer = () => {
    const server = new Server({ name: 'shop', version: '1.0.0' }, { capabilities: { tools: {} } });
    server.setRequestHandler('tools/list', async () => ({
      tools: [
        {
          name: 'order',
          description: 'Orders an item',
          inputSchema: {
            type: 'object',
            properties: { sku: { type: 'string' }, quantity: { type: 'integer', minimum: 1 } },
            required: ['sku', 'quantity'],
          },
        },
        {
          name: 'quote',
          description: 'Quotes a price',
          inputSchema: {
            type: 'object',
            properties: { sku: { type: 'string' }, valid: { type: 'boolean' } },
            required: ['sku'],
          },
          outputSchema: {
            type: 'object',
            properties: { price: { type: 'number' }, currency: { type: 'string' } },
            required: ['price', 'currency'],
          },
        },
      ],
    }));
    server.setRequestHandler('tools/call', async request => {
      const args = request.params.arguments ?? {};
      if (request.params.name === 'order') {
        return { content: [{ type: 'text', text: `ordered ${String(args.quantity)} x ${String(args.sku)}` }] };
      }
      // A server that breaks its own outputSchema when asked to.
      const structuredContent = args.valid ? { price: 9.5, currency: 'EUR' } : { price: 'cheap' };
      return { content: [{ type: 'text', text: JSON.stringify(structuredContent) }], structuredContent };
    });
    return server;
  };
  const handler = toNodeHandler(createMcpHandler(() => createMcpServer(), { legacy: 'stateless' }));
  const httpServer = createServer((req, res) => void handler(req, res));
  return new Promise(resolve => httpServer.listen(0, '127.0.0.1', () => resolve(httpServer)));
}

describe('JSON Schema validation in workerd', () => {
  const llm = new LLMock({ port: 0 });
  let mcpServer: HttpServer;
  let projectDir: string;
  let dev: Unstable_DevWorker;
  const cwd = process.cwd();

  const post = async <T>(path: string, body: unknown = {}): Promise<Captured<T>> => {
    const response = await dev.fetch(path, { method: 'POST', body: JSON.stringify(body) });
    const json = (await response.json()) as Captured<T>;
    expect(json.crashed).toBeUndefined();
    return json;
  };
  const validate = (schema: string, value: unknown) => post<Validation>('/validate', { schema, value });

  beforeAll(async () => {
    await llm.start();
    const toolCase = (prompt: string, name: string, args: unknown) => {
      llm.on(
        { endpoint: 'chat', userMessage: prompt, hasToolResult: false },
        {
          toolCalls: [{ id: `call_${prompt}`, name, arguments: JSON.stringify(args) }],
        },
      );
      llm.on({ endpoint: 'chat', userMessage: prompt, hasToolResult: true }, { content: 'done' });
    };
    // The exact payload from #14503: a workflow called as an agent tool.
    toolCase('case:workflow-valid', 'workflow-workflowTest', { inputData: { test: '123' }, initialState: null });
    toolCase('case:workflow-invalid', 'workflow-workflowTest', { inputData: { test: 123 } });
    toolCase('case:refined-valid', 'refined', { from: 1, to: 3 });
    toolCase('case:refined-invalid', 'refined', { from: 'one', to: 3 });
    toolCase('case:refined-backwards', 'refined', { from: 3, to: 1 });
    toolCase('case:json-valid', 'jsonSchemaTool', { name: 'Ada', age: 36 });
    toolCase('case:json-invalid', 'jsonSchemaTool', { name: 'Ada', age: 'old' });
    toolCase('case:ai-sdk-valid', 'aiSdkTool', { a: 1, b: 2 });
    toolCase('case:legacy-ai-sdk-valid', 'legacyAiSdkTool', { a: 2, b: 3 });

    mcpServer = await startMcpServer();
    const mcpUrl = `http://127.0.0.1:${(mcpServer.address() as AddressInfo).port}/mcp`;

    // The configuration the Cloudflare deployer generates for users, including its module aliases.
    projectDir = await mkdtemp(join(import.meta.dirname, '..', '.workerd-test-'));
    const mastraDir = join(projectDir, '.mastra');
    await mkdir(join(mastraDir, 'output'), { recursive: true });
    await new CloudflareDeployer({ name: 'json-schema-validation' }).writeFiles(mastraDir);
    const worker = join(mastraDir, 'output', 'json-schema-worker.ts');
    await copyFile(fixture, worker);

    process.chdir(projectDir);
    dev = await unstable_dev(worker, {
      config: join(projectDir, 'wrangler.jsonc'),
      ip: '127.0.0.1',
      port: 0,
      vars: { MCP_URL: mcpUrl, MODEL_URL: `${llm.url.replace(/\/+$/, '')}/v1` },
      logLevel: 'error',
      experimental: { disableExperimentalWarning: true, testMode: true },
    });
  }, 120_000);

  afterAll(async () => {
    await dev?.stop();
    process.chdir(cwd);
    await llm.stop();
    await new Promise(resolve => mcpServer?.close(resolve));
    await rm(projectDir, { recursive: true, force: true });
  });

  // Must run first: the first validation in a fresh Worker has to return synchronously, because core
  // rejects tool input schemas that validate asynchronously.
  it('accepts valid input on the first validation in a fresh Worker, synchronously', async () => {
    const { output, errors } = await validate('person', { name: 'Ada', age: 36, items: [{ name: 'pen' }] });
    expect(output).toEqual({
      isPromise: false,
      result: { value: { name: 'Ada', age: 36, items: [{ name: 'pen' }] } },
    });
    // Ajv logs the generated source of a schema it fails to compile. Seeing it means Ajv was bundled.
    expect(errors.join('\n')).not.toContain('Error compiling schema');
  });

  it('rejects a wrong type and a missing required field with Standard Schema paths', async () => {
    const wrongType = await validate('person', { name: 'Ada', age: 'old', items: [{ name: 'pen' }, {}] });
    expect(wrongType.output.isPromise).toBe(false);
    const issues = wrongType.output.result.issues!;
    expect(issues.map(issue => issue.path)).toEqual(expect.arrayContaining([['age'], ['items', 1]]));
    expect(JSON.stringify(issues)).not.toContain(CODEGEN_ERROR);

    const missing = await validate('person', { name: 'Ada' });
    expect(missing.output.result.issues).toEqual([
      { message: expect.stringContaining('"age"'), path: [], code: 'required', missingProperty: 'age' },
    ]);
  });

  it('rejects extra properties when additionalProperties is false', async () => {
    expect((await validate('closed', { name: 'Ada' })).output.result).toEqual({ value: { name: 'Ada' } });
    const extra = await validate('closed', { name: 'Ada', role: 'admin' });
    expect(extra.output.result.issues).toEqual([
      { message: 'Property "role" does not match additional properties schema.', path: [] },
    ]);
  });

  it('follows $ref through definitions and recursive $defs', async () => {
    expect((await validate('ref', { address: { city: 'Oslo' } })).output.result.issues).toBeUndefined();
    const badRef = await validate('ref', { address: { city: 7 } });
    expect(badRef.output.result.issues).toEqual([
      { message: expect.any(String), path: ['address', 'city'], code: 'invalid_type', expected: 'string' },
    ]);

    const tree = { root: { name: 'a', children: [{ name: 'b', children: [{ name: 'c' }] }] } };
    expect((await validate('recursive', tree)).output.result.issues).toBeUndefined();
    const badTree = await validate('recursive', { root: { name: 'a', children: [{ children: [] }] } });
    expect(badTree.output.result.issues).toEqual([
      {
        message: expect.stringContaining('"name"'),
        path: ['root', 'children', 0],
        code: 'required',
        missingProperty: 'name',
      },
    ]);
  });

  it('enforces uuid, date-time and uri formats', async () => {
    const valid = { id: '0f8fad5b-d9cb-469f-a165-70867728950e', at: '2026-11-05T10:00:00Z', site: 'https://mastra.ai' };
    expect((await validate('formats', valid)).output.result.issues).toBeUndefined();
    const invalid = await validate('formats', { id: 'nope', at: 'tomorrow', site: 'not a uri' });
    expect(invalid.output.result.issues?.map(issue => issue.path)).toEqual([['id'], ['at'], ['site']]);
  });

  it('validates a schema created while handling a request', async () => {
    const schema = { type: 'object', properties: { n: { type: 'integer' } }, required: ['n'] };
    const created = await post<Validation>('/validate-new', { schema, value: { n: 1.5 } });
    expect(created.output).toEqual({
      isPromise: false,
      result: { issues: [expect.objectContaining({ path: ['n'] })] },
    });
  });

  // A custom format cannot be honoured without Ajv. Validating without it would accept input the
  // schema's author meant to reject, so wrapping the schema throws.
  it('throws for custom ajvOptions when the schema is wrapped', async () => {
    const { output } = await post<{ thrown: string | null }>('/ajv-options');
    expect(output.thrown).toContain('ajvOptions are not supported');
    expect(output.thrown).toContain('Cloudflare Workers');
  });

  it('explains why getAjv() is unavailable', async () => {
    const { output } = await post<{ thrown: string | null }>('/get-ajv');
    expect(output.thrown).toContain('getAjv() is not supported');
    expect(output.thrown).toContain('@cfworker/json-schema');
  });

  // Known differences between @cfworker/json-schema and Ajv, documented rather than fixed. Ajv rejects both.
  it('known difference: accepts 0.3 as a multiple of 0.1', async () => {
    expect((await validate('multipleOf', 0.3)).output.result).toEqual({ value: 0.3 });
    expect((await validate('multipleOf', 0.35)).output.result.issues).toHaveLength(1);
  });

  it('known difference: accepts "a@b" as an email', async () => {
    expect((await validate('email', 'a@b')).output.result).toEqual({ value: 'a@b' });
    expect((await validate('email', 'not-an-email')).output.result.issues).toHaveLength(1);
  });

  it('runs a tool whose inputSchema is JSON Schema through core validation', async () => {
    const valid = await post<unknown>('/tool', { value: { name: 'Ada', age: 36 } });
    expect(valid.output).toEqual({ greeting: 'Hello Ada' });
    const invalid = await post<{ error?: boolean; message?: string }>('/tool', { value: { name: 'Ada', age: 'old' } });
    expect(invalid.output.error).toBe(true);
    expect(invalid.output.message).toContain('age');
    expect(invalid.output.message).not.toContain(CODEGEN_ERROR);
  });

  describe('agent tool calls', () => {
    const runAgent = async (prompt: string, legacy = false) => {
      const { output } = await post<{ toolName: string; result: any }[]>('/agent', { prompt, legacy });
      expect(output).toHaveLength(1);
      return output[0]!.result;
    };

    it('runs a workflow as a tool with the payload from #14503', async () => {
      const result = await runAgent('case:workflow-valid');
      expect(result).toMatchObject({ result: { echoed: '123' } });
      const invalid = await runAgent('case:workflow-invalid');
      expect(invalid).toMatchObject({ error: true });
      expect(invalid.message).toContain('inputData.test');
      expect(invalid.message).not.toContain(CODEGEN_ERROR);
    });

    it('runs a tool whose Zod schema uses .refine()', async () => {
      expect(await runAgent('case:refined-valid')).toEqual({ length: 2 });
      const invalid = await runAgent('case:refined-invalid');
      expect(invalid).toMatchObject({ error: true });
      expect(invalid.message).toContain('from');
      expect(invalid.message).not.toContain(CODEGEN_ERROR);
      // Well-typed input that only the refinement rejects.
      const backwards = await runAgent('case:refined-backwards');
      expect(backwards).toMatchObject({ error: true });
      expect(backwards.message).toContain('to must not be before from');
    });

    it('runs a tool whose inputSchema is JSON Schema', async () => {
      expect(await runAgent('case:json-valid')).toEqual({ greeting: 'Hello Ada' });
      const invalid = await runAgent('case:json-invalid');
      expect(invalid).toMatchObject({ error: true });
      expect(invalid.message).not.toContain(CODEGEN_ERROR);
    });

    // AI SDK `jsonSchema()` without a `validate` function does not validate input, in Node as in Workers,
    // so only the valid call is checked.
    it('runs an AI SDK tool with a JSON Schema inputSchema', async () => {
      expect(await runAgent('case:ai-sdk-valid')).toEqual({ sum: 3 });
    });

    // Not fixed here: core converts AI SDK v4 `parameters` given as plain JSON Schema into Zod by evaluating
    // generated source with `Function` (resolveSerializedZodOutput in packages/core/src/utils.ts), which
    // Workers forbid. The agent fails while listing its tools. Tracked in #32132.
    it.fails('runs an AI SDK v4 tool with JSON Schema parameters', async () => {
      expect(await runAgent('case:legacy-ai-sdk-valid', true)).toEqual({ product: 6 });
    });
  });

  it('validates MCP tool input and structured output', async () => {
    const { output } = await post<Record<string, any>>('/mcp');
    expect(output.tools).toEqual(['shop_order', 'shop_quote']);
    expect(JSON.stringify(output.validInput)).toContain('ordered 2 x A-1');
    expect(output.invalidInput.result).toMatchObject({ error: true });
    expect(output.invalidInput.result.message).toContain('quantity');
    expect(output.validOutput).toEqual({ result: { price: 9.5, currency: 'EUR' } });
    expect(JSON.stringify(output.invalidOutput)).toMatch(/price/);
    expect(JSON.stringify(output.invalidOutput)).not.toContain(CODEGEN_ERROR);
    expect(output.invalidOutput.result?.price).not.toBe('cheap');
  });
});

// MCPServer on Workers runs through the deployer's build, so this goes through the same steps as
// `mastra build` with the Cloudflare deployer (see workerd-builtin-mcp.test.ts).
const requireFromServer = createRequire(
  createRequire(fileURLToPath(import.meta.resolve('@mastra/deployer'))).resolve('@mastra/server/package.json'),
);
const mcpPackageDir = dirname(requireFromServer.resolve('@mastra/mcp/package.json'));

describe('MCPServer tool validation in workerd', () => {
  let projectDir: string;
  const previousSkipInstall = process.env.MASTRA_BUILD_SKIP_INSTALL;

  beforeAll(async () => {
    process.env.MASTRA_BUILD_SKIP_INSTALL = 'true';
    projectDir = await mkdtemp(join(import.meta.dirname, '..', '.workerd-test-'));
    const mastraDir = join(projectDir, 'src', 'mastra');
    await mkdir(mastraDir, { recursive: true });
    await mkdir(join(projectDir, 'node_modules', '@mastra'), { recursive: true });
    await symlink(join(import.meta.dirname, '..'), join(projectDir, 'node_modules', '@mastra', 'deployer-cloudflare'));
    await symlink(mcpPackageDir, join(projectDir, 'node_modules', '@mastra', 'mcp'));
    await writeFile(join(projectDir, 'package.json'), JSON.stringify({ name: 'mcp-server-worker', type: 'module' }));
    await writeFile(
      join(mastraDir, 'index.ts'),
      `import { Mastra } from '@mastra/core/mastra';
import { createTool } from '@mastra/core/tools';
import { CloudflareDeployer } from '@mastra/deployer-cloudflare';
import { MCPServer } from '@mastra/mcp';

const order = createTool({
  id: 'order',
  description: 'Orders an item',
  inputSchema: {
    type: 'object',
    properties: { sku: { type: 'string' }, quantity: { type: 'integer', minimum: 1 } },
    required: ['sku', 'quantity'],
  },
  outputSchema: {
    type: 'object',
    properties: { total: { type: 'number' } },
    required: ['total'],
  },
  execute: async ({ quantity }) => ({ total: quantity * 2.5 }),
});

export const mastra = new Mastra({
  deployer: new CloudflareDeployer({ name: 'mcp-server-worker' }),
  mcpServers: {
    shop: new MCPServer({ id: 'shop', name: 'shop', version: '1.0.0', legacy: 'stateless', tools: { order } }),
  },
});
`,
    );
  });

  afterAll(async () => {
    if (previousSkipInstall === undefined) {
      delete process.env.MASTRA_BUILD_SKIP_INSTALL;
    } else {
      process.env.MASTRA_BUILD_SKIP_INSTALL = previousSkipInstall;
    }
    await rm(projectDir, { recursive: true, force: true });
  });

  it('validates tool arguments and structured output', async () => {
    const mastraDir = join(projectDir, 'src', 'mastra');
    const userEntry = join(mastraDir, 'index.ts');
    const outputDirectory = join(projectDir, '.mastra');

    const fsAgents = await prepareFsAgentsEntry(mastraDir, userEntry, outputDirectory);
    const deployer = new CloudflareDeployer({ name: 'mcp-server-worker' });
    deployer.setConfigEntryFile(userEntry);
    const toolsPaths = deployer.getAllToolPaths(mastraDir, fsAgents.toolPaths);
    await deployer.prepare(outputDirectory);
    await writeFsAgentsEntry(fsAgents);
    await deployer.bundle(fsAgents.entryFile, outputDirectory, { toolsPaths, projectRoot: projectDir });

    const cwd = process.cwd();
    process.chdir(projectDir);
    try {
      const dev = await unstable_dev(join(outputDirectory, 'output', 'index.mjs'), {
        config: join(projectDir, 'wrangler.jsonc'),
        ip: '127.0.0.1',
        port: 0,
        logLevel: 'error',
        experimental: { disableExperimentalWarning: true, testMode: true },
      });
      try {
        const headers = {
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
          'mcp-protocol-version': '2025-06-18',
        };
        const rpc = async (id: number, method: string, params: unknown) => {
          const response = await dev.fetch('/api/mcp/shop/mcp', {
            method: 'POST',
            headers,
            body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
          });
          const text = await response.text();
          expect(response.status, text).toBe(200);
          return JSON.parse(text.match(/^data: (.*)$/m)?.[1] ?? text);
        };
        await rpc(1, 'initialize', {
          protocolVersion: '2025-06-18',
          capabilities: {},
          clientInfo: { name: 'test', version: '1.0.0' },
        });

        const valid = await rpc(2, 'tools/call', { name: 'order', arguments: { sku: 'A-1', quantity: 2 } });
        expect(valid.result.isError).toBeFalsy();
        expect(valid.result.structuredContent).toEqual({ total: 5 });

        const invalid = await rpc(3, 'tools/call', { name: 'order', arguments: { sku: 'A-1', quantity: 'two' } });
        const invalidText = JSON.stringify(invalid);
        expect(invalidText).toContain('quantity');
        expect(invalidText).not.toContain(CODEGEN_ERROR);
        expect(invalid.result?.structuredContent).toBeUndefined();
      } finally {
        await dev.stop();
      }
    } finally {
      process.chdir(cwd);
    }
  }, 180_000);
});
