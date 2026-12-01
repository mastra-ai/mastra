// Runs in workerd (see ../../../workerd-json-schema-validation.test.ts). Workers forbid code generation from
// strings while handling a request, so every validation below runs inside `fetch`.
import { jsonSchema, tool as aiTool } from '@internal/ai-v6';
import { Agent } from '@mastra/core/agent';
import { Mastra } from '@mastra/core/mastra';
import { createTool } from '@mastra/core/tools';
import { createStep, createWorkflow } from '@mastra/core/workflows';
import { MCPClient } from '@mastra/mcp';
import type { JSONSchema7 } from '@mastra/schema-compat';
import { toStandardSchema } from '@mastra/schema-compat/adapters/json-schema';
import { z } from 'zod';
import { z as z3 } from 'zod/v3';

interface Env {
  MCP_URL: string;
  MODEL_URL: string;
}

const schemas: Record<string, JSONSchema7> = {
  person: {
    type: 'object',
    properties: {
      name: { type: 'string' },
      age: { type: 'number', minimum: 0 },
      items: { type: 'array', items: { type: 'object', properties: { name: { type: 'string' } }, required: ['name'] } },
    },
    required: ['name', 'age'],
  },
  closed: {
    type: 'object',
    properties: { name: { type: 'string' } },
    additionalProperties: false,
  },
  ref: {
    type: 'object',
    properties: { address: { $ref: '#/definitions/address' } },
    required: ['address'],
    definitions: {
      address: { type: 'object', properties: { city: { type: 'string' } }, required: ['city'] },
    },
  },
  recursive: {
    $schema: 'https://json-schema.org/draft/2020-12/schema',
    type: 'object',
    properties: { root: { $ref: '#/$defs/node' } },
    required: ['root'],
    $defs: {
      node: {
        type: 'object',
        properties: { name: { type: 'string' }, children: { type: 'array', items: { $ref: '#/$defs/node' } } },
        required: ['name'],
      },
    },
  },
  formats: {
    type: 'object',
    properties: {
      id: { type: 'string', format: 'uuid' },
      at: { type: 'string', format: 'date-time' },
      site: { type: 'string', format: 'uri' },
    },
  },
  multipleOf: { type: 'number', multipleOf: 0.1 },
  email: { type: 'string', format: 'email' },
};

// Created at startup, as applications do. Only `validate` compiles, and that runs during a request.
const wrappers = Object.fromEntries(Object.entries(schemas).map(([name, schema]) => [name, toStandardSchema(schema)]));
const withAjvOptions = () =>
  toStandardSchema({ type: 'string', format: 'even' }, { ajvOptions: { formats: { even: /^\d*[02468]$/ } } });

const jsonSchemaTool = createTool({
  id: 'json-schema-tool',
  description: 'Greets a person',
  inputSchema: schemas.person!,
  execute: async input => ({ greeting: `Hello ${(input as { name: string }).name}` }),
});

// With Zod 3 (the version in #14503), .refine() turns the object into ZodEffects, which reaches the model
// through the JSON Schema adapter.
const refinedTool = createTool({
  id: 'refined',
  description: 'Books a range',
  inputSchema: z3.object({ from: z3.number(), to: z3.number() }).refine(range => range.to >= range.from, {
    message: 'to must not be before from',
  }),
  execute: async input => ({ length: input.to - input.from }),
});

const workflowTest = createWorkflow({
  id: 'workflow-test',
  inputSchema: z.object({ test: z.string() }),
  outputSchema: z.object({ echoed: z.string() }),
})
  .then(
    createStep({
      id: 'echo',
      inputSchema: z.object({ test: z.string() }),
      outputSchema: z.object({ echoed: z.string() }),
      execute: async ({ inputData }) => ({ echoed: inputData.test }),
    }),
  )
  .commit();

const aiSdkTool = aiTool({
  description: 'Adds two numbers',
  inputSchema: jsonSchema<{ a: number; b: number }>({
    type: 'object',
    properties: { a: { type: 'number' }, b: { type: 'number' } },
    required: ['a', 'b'],
  }),
  execute: async ({ a, b }) => ({ sum: a + b }),
});

// AI SDK v4 tools declare `parameters` instead of `inputSchema`. Core turns plain JSON Schema parameters into
// Zod by evaluating generated source (resolveSerializedZodOutput), a separate code-generation path.
const legacyAiSdkTool = {
  description: 'Multiplies two numbers',
  parameters: {
    type: 'object',
    properties: { a: { type: 'number' }, b: { type: 'number' } },
    required: ['a', 'b'],
  },
  execute: async ({ a, b }: { a: number; b: number }) => ({ product: a * b }),
};

/** Runs `fn`, capturing what it logs through console.warn and console.error. */
async function capture<T>(fn: () => Promise<T> | T) {
  const warnings: string[] = [];
  const errors: string[] = [];
  const { warn, error } = console;
  console.warn = (...args: unknown[]) => void warnings.push(args.map(String).join(' '));
  console.error = (...args: unknown[]) => void errors.push(args.map(String).join(' '));
  try {
    return { output: await fn(), warnings, errors };
  } finally {
    console.warn = warn;
    console.error = error;
  }
}

/** Validates and reports whether the result was synchronous, which core's tool validation requires. */
async function validate(wrapper: ReturnType<typeof toStandardSchema>, value: unknown) {
  const result = wrapper['~standard'].validate(value);
  return { isPromise: result instanceof Promise, result: await result };
}

async function runAgent(env: Env, prompt: string, legacy: boolean) {
  const agent = new Agent({
    id: 'validator',
    name: 'validator',
    instructions: 'Use the tools.',
    model: { id: 'openai/gpt-4o-mini', url: env.MODEL_URL, apiKey: 'aimock-test-key' },
    // Kept apart: the v4 tool fails while the agent lists its tools, which would fail every other case.
    tools: legacy ? { legacyAiSdkTool } : { refined: refinedTool, jsonSchemaTool, aiSdkTool },
    workflows: { workflowTest },
  });
  new Mastra({ agents: { validator: agent }, workflows: { workflowTest }, logger: false });
  const output = await agent.generate(prompt);
  return output.toolResults.map(result => ({ toolName: result.payload.toolName, result: result.payload.result }));
}

async function runMcp(env: Env) {
  const mcp = new MCPClient({ id: `workerd-${crypto.randomUUID()}`, servers: { shop: { url: new URL(env.MCP_URL) } } });
  try {
    const tools = await mcp.listTools();
    const run = async (name: string, input: unknown) => {
      try {
        return { result: await tools[name]!.execute!(input as never, {} as never) };
      } catch (error) {
        return { thrown: error instanceof Error ? error.message : String(error) };
      }
    };
    return {
      tools: Object.keys(tools).sort(),
      validInput: await run('shop_order', { sku: 'A-1', quantity: 2 }),
      invalidInput: await run('shop_order', { sku: 'A-1', quantity: 'two' }),
      validOutput: await run('shop_quote', { sku: 'A-1', valid: true }),
      invalidOutput: await run('shop_quote', { sku: 'A-1', valid: false }),
    };
  } finally {
    await mcp.disconnect();
  }
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const { pathname } = new URL(request.url);
    const body = request.method === 'POST' ? ((await request.json()) as Record<string, any>) : {};
    try {
      switch (pathname) {
        case '/validate':
          return Response.json(await capture(() => validate(wrappers[body.schema]!, body.value)));
        case '/validate-new':
          return Response.json(await capture(() => validate(toStandardSchema(body.schema), body.value)));
        case '/ajv-options':
          return Response.json(await capture(() => validate(withAjvOptions(), body.value)));
        case '/get-ajv':
          return Response.json(
            await capture(() => {
              try {
                withAjvOptions().getAjv();
                return { thrown: null };
              } catch (error) {
                return { thrown: (error as Error).message };
              }
            }),
          );
        case '/tool':
          return Response.json(await capture(() => jsonSchemaTool.execute!(body.value, {} as never)));
        case '/agent':
          return Response.json(await capture(() => runAgent(env, body.prompt, body.legacy === true)));
        case '/mcp':
          return Response.json(await capture(() => runMcp(env)));
        default:
          return new Response('not found', { status: 404 });
      }
    } catch (error) {
      return Response.json({ crashed: error instanceof Error ? `${error.message}\n${error.stack}` : String(error) });
    }
  },
};
