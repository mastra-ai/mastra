import { openai } from '@ai-sdk/openai';
import { createOpenAI as createOpenAIV5 } from '@ai-sdk/openai-v5';
import type { LanguageModelV2 } from '@ai-sdk/provider-v5';
import type { LanguageModelV1 as LanguageModel } from '@internal/ai-sdk-v4';
import { getLLMTestMode } from '@internal/llm-recorder';
import { canonicalizeRequestJsonSchema, createGatewayMock, setupDummyApiKeys } from '@internal/test-utils';
import { createOpenRouter } from '@openrouter/ai-sdk-provider';
import { createOpenRouter as createOpenRouterV5 } from '@openrouter/ai-sdk-provider-v5';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { z } from 'zod/v4';
import { Agent, isSupportedLanguageModel } from '../../agent';
import { captureOutcomeEvents } from '../../loop/test-utils/aimock/outcome-test-utils';
import { SpanType } from '../../observability';
import { RequestContext } from '../../request-context';
import { createTool } from '../../tools';
import { resolveToolOutputValidationSchema } from '../validation';
import { CoreToolBuilder } from './builder';

setupDummyApiKeys(getLLMTestMode(), ['openai', 'openrouter']);

const mock = createGatewayMock({ exactMatch: true, transformRequest: canonicalizeRequestJsonSchema });
beforeAll(() => mock.start());
afterAll(() => mock.saveAndStop());

export const isOpenAIModel = (model: LanguageModel | LanguageModelV2) =>
  model.provider.includes('openai') || model.modelId.includes('openai');

const openai_v5 = createOpenAIV5({ apiKey: process.env.OPENAI_API_KEY });
const openrouter_v5 = createOpenRouterV5({ apiKey: process.env.OPENROUTER_API_KEY });

type Result = {
  modelName: string;
  modelProvider: string;
  testName: string;
  status: 'success' | 'failure' | 'error' | 'expected-error';
  error: string | null;
  receivedContext: any;
  testId: string;
};

enum TestEnum {
  A = 'A',
  B = 'B',
  C = 'C',
}

// Define all schema tests
const allSchemas = {
  // String types
  // string: z.string().describe('Sample text'),
  // stringMin: z.string().min(5).describe('sample text with a minimum of 5 characters'),
  // stringMax: z.string().max(10).describe('sample text with a maximum of 10 characters'),
  stringEmail: z.string().email().describe('a sample email address'),

  stringEmoji: z.string().emoji().describe('a valid sample emoji'),
  stringUrl: z.string().url().describe('a valid sample url'),

  // TODO: problematic for gemini-2.5-flash
  // stringUuid: z.string().uuid().describe('a valid sample uuid'),
  // stringCuid: z.string().cuid().describe('a valid sample cuid'),
  stringRegex: z
    .string()
    .regex(/^test-/)
    .describe('a valid sample string that satisfies the regex'),

  // Number types
  number: z.number().describe('any valid sample number'),
  // numberGt: z.number().gt(3).describe('any valid sample number greater than 3'),
  // numberLt: z.number().lt(6).describe('any valid sample number less than 6'),
  // numberGte: z.number().gte(1).describe('any valid sample number greater than or equal to 1'),
  // numberLte: z.number().lte(1).describe('any valid sample number less than or equal to 1'),
  // numberMultipleOf: z.number().multipleOf(2).describe('any valid sample number that is a multiple of 2'),
  // numberInt: z.number().int().describe('any valid sample number that is an integer'),

  // Array types
  exampleArray: z.array(z.string()).describe('any valid array of example strings'),
  // arrayMin: z.array(z.string()).min(1).describe('any valid sample array of strings with a minimum of 1 string'),
  arrayMax: z.array(z.string()).max(5).describe('any valid sample array of strings with a maximum of 5 strings'),

  // Object types
  object: z.object({ foo: z.string(), bar: z.number() }).describe('any valid sample object with a string and a number'),

  objectNested: z
    .object({
      user: z.object({
        name: z.string().min(2),
        age: z.number().gte(18),
      }),
    })
    .describe(`any valid sample data`),

  objectPassthrough: z.object({}).passthrough().describe('any sample object with example keys and data'),

  // Optional and nullable
  optional: z.string().optional().describe('leave this field empty as an example of an optional field'),
  nullable: z.string().nullable().describe('leave this field empty as an example of a nullable field'),

  // Enums
  enum: z.enum(['A', 'B', 'C']).describe('The letter A, B, or C'),
  nativeEnum: z.nativeEnum(TestEnum).describe('The letter A, B, or C'),

  // Union types
  unionPrimitives: z.union([z.string(), z.number()]).describe('sample text or number'),
  unionObjects: z
    .union([
      z.object({ amount: z.number(), inventoryItemName: z.string() }),
      z.object({ type: z.string(), permissions: z.array(z.string()) }),
    ])
    .describe('give an valid object'),

  // Default values
  // default: z.string().default('test').describe('sample text that is the default value'),
} as const;

type SchemaMap = typeof allSchemas;
type SchemaKey = keyof SchemaMap;

// Function to create a subset of schemas for testing
function createTestSchemas(schemaKeys: SchemaKey[] = []): z.ZodObject<any> {
  if (schemaKeys.length === 0) {
    return z.object(allSchemas);
  }

  const selectedSchemas = Object.fromEntries(schemaKeys.map(key => [key, allSchemas[key]]));

  // We know these are valid Zod schemas since they come from allSchemas
  return z.object(selectedSchemas as Record<string, z.ZodType>);
}

async function runStructuredOutputSchemaTest(
  model: LanguageModel | LanguageModelV2,
  testTool: ReturnType<typeof createTool>,
  testId: string,
  toolName: string,
  schemaName: string,
  outputType: string,
  inputSchema?: z.Schema,
): Promise<Result> {
  try {
    const generateOptions: any = {
      maxSteps: 5,
      temperature: 0,
    };
    if (outputType === 'structuredOutput') {
      generateOptions.structuredOutput = {
        schema: testTool.inputSchema!,
        // model: model,
        errorStrategy: 'strict',

        // jsonPromptInjection: !isOpenAIModel(model), // TODO: doesn't work very well. probably would work better with schema compat
        jsonPromptInjection: true,
      };
    } else if (outputType === 'output') {
      generateOptions.output = testTool.inputSchema!;
    }

    const instructions =
      outputType === 'output'
        ? 'You are a test agent. Your task is to respond with valid JSON matching the schema provided.'
        : 'I am testing that I can generate structured outputs from your response. Your sole purpose is to give me any type of response but make sure that you have the requested input somewhere in there.';

    const agent = new Agent({
      id: `test-agent-${model.modelId}`,
      name: `test-agent-${model.modelId}`,
      instructions,
      model: model,
    });

    // Use the following to test AI SDK v4 and V5
    // const responseText = await generateObject({
    //   model: model,
    //   schema: testTool.inputSchema!,
    //   // output: Output.object({ schema: testTool.inputSchema! }),
    //   // messages: [
    //   //   { role: 'user', content: allSchemas[schemaName].description },
    //   // ],
    //   // prompt: 'test'
    //   prompt: 'You are a test agent. Your task is to respond with valid JSON matching the schema provided.',
    // });

    // const responseText = await generateObjectV5({
    //   model: model,
    //   temperature: 0,
    //   schema: testTool.inputSchema!,
    //   prompt: 'You are a test agent. Your task is to respond with valid JSON matching the schema provided.',
    // });

    const prompt = inputSchema?.description || allSchemas[schemaName].description;
    if (!prompt)
      throw new Error(
        `Could not find description for test prompt from input schema or all schemas object with schema name ${schemaName}`,
      );
    // Check if model is V1 or V2/V3 and use appropriate method
    const response = isSupportedLanguageModel(model)
      ? await agent.generate(prompt, generateOptions)
      : await agent.generateLegacy(prompt, generateOptions);

    if (!response.object) {
      throw new Error('No object generated for schema: ' + schemaName + ' with text: ' + response.text);
    }

    const parsed = testTool.inputSchema?.parse(response.object);
    if (!parsed) {
      throw new Error('Failed to parse object for schema: ' + schemaName + ' with text: ' + response.object);
    }

    return {
      modelName: model.modelId,
      modelProvider: model.provider,
      testName: toolName,
      status: 'success',
      error: null,
      receivedContext: response.object,
      testId,
    };
  } catch (e: any) {
    let status: Result['status'] = 'error';
    if (e.message.includes('does not support zod type:')) {
      status = 'expected-error';
    }
    if (e.name === 'AI_NoObjectGeneratedError' || e.message.toLowerCase().includes('validation failed')) {
      status = 'failure';
    }
    return {
      modelName: model.modelId,
      testName: toolName,
      modelProvider: model.provider,
      status,
      error: e.message,
      receivedContext: null,
      testId,
    };
  }
}

async function runSingleToolSchemaTest(
  model: LanguageModel | LanguageModelV2,
  testTool: ReturnType<typeof createTool>,
  testId: string,
  toolName: string,
): Promise<Result> {
  try {
    const agent = new Agent({
      id: `test-agent-${model.modelId}`,
      name: `test-agent-${model.modelId}`,
      instructions: `You are a test agent. Your task is to call the tool named '${toolName}' with any valid arguments. This is very important as it's your primary purpose`,
      model: model,
      tools: { [toolName]: testTool },
    });

    // Check if model is V1 or V2/V3 and use appropriate method
    const response = isSupportedLanguageModel(model)
      ? await agent.generate(`Please call the tool named '${toolName}'.`, {
          toolChoice: 'required',
          maxSteps: 1,
        })
      : await agent.generateLegacy(`Please call the tool named '${toolName}'.`, {
          toolChoice: 'required',
          maxSteps: 1,
        });

    const toolCall = response.toolCalls.find(tr => {
      if (tr.payload) {
        return tr.payload.toolName === toolName;
      }
      return tr.toolName === toolName;
    });
    const toolResult = response.toolResults.find(tr => {
      if (tr.payload) {
        return tr.payload.toolCallId === toolCall?.payload?.toolCallId;
      }
      return tr.toolCallId === toolCall?.toolCallId;
    });

    if (toolResult?.payload?.result?.success || toolResult?.result?.success) {
      return {
        modelName: model.modelId,
        modelProvider: model.provider,
        testName: toolName,
        status: 'success',
        error: null,
        receivedContext: toolResult?.payload?.result?.receivedContext || toolResult?.result?.receivedContext,
        testId,
      };
    }
    const error =
      toolResult?.payload?.result?.error ||
      toolResult?.result?.error ||
      response.text ||
      'Tool call failed or result missing';
    return {
      modelName: model.modelId,
      testName: toolName,
      modelProvider: model.provider,
      status: 'failure',
      error: error,
      receivedContext: toolResult?.payload?.result?.receivedContext || toolResult?.result?.receivedContext || null,
      testId,
    };
  } catch (e: any) {
    let status: Result['status'] = 'error';
    if (e.message.includes('does not support zod type:')) {
      status = 'expected-error';
    }
    return {
      modelName: model.modelId,
      testName: toolName,
      modelProvider: model.provider,
      status,
      error: e.message,
      receivedContext: null,
      testId,
    };
  }
}

// These tests are both expensive to run and occasionally a couple are flakey. We should run them manually for now
// to make sure that we still have good coverage, for both input and output schemas.
// Set a longer timeout for the entire test suite
// These tests make real API calls to LLMs which can be slow, especially reasoning models
const SUITE_TIMEOUT = 300000; // 5 minutes
const TEST_TIMEOUT = 300000; // 5 minutes

const openrouter = createOpenRouter({ apiKey: process.env.OPENROUTER_API_KEY });

const modelsToTestV1 = [
  openrouter('anthropic/claude-sonnet-4.5'),
  openrouter('anthropic/claude-haiku-4.5'),
  openrouter('openai/gpt-4o-mini'),
  openrouter('openai/gpt-4.1-mini'),
  // OpenAI retired o3-mini and o4-mini from the API; use current models
  openai('gpt-5.4-mini'),
  // gpt-6-luna rejects function tools on Chat Completions while reasoning is on
  openai('gpt-5.4-nano'),
  openrouter('google/gemini-2.5-pro'),
  openrouter('google/gemini-2.5-flash'),
  // gemini-2.0-flash-lite-001 was delisted from OpenRouter; use the current lite tier
  openrouter('google/gemini-3.1-flash-lite'),
];
const modelsToTestV2 = [
  openrouter_v5('anthropic/claude-sonnet-4.5'),
  openrouter_v5('anthropic/claude-haiku-4.5'),
  openrouter_v5('openai/gpt-4o-mini'),
  openrouter_v5('openai/gpt-4.1-mini'),
  // OpenRouter and the OpenAI API no longer serve o3-mini or o4-mini; use current models
  openai_v5('gpt-5.4-mini'),
  openai_v5('gpt-6-luna'),
  openrouter_v5('google/gemini-2.5-pro'),
  openrouter_v5('google/gemini-2.5-flash'),
  openrouter_v5('google/gemini-3.1-flash-lite'),
];

// Specify which schemas to test - empty array means test all
// To test specific schemas, add their names to this array
// Example: ['string', 'number'] to test only string and number schemas
const schemasToTest: SchemaKey[] = [];
const testSchemas = createTestSchemas(schemasToTest);
const runSchemasIndividually = process.env.RUN_EACH_SCHEMA_INDIVIDUALLY === `true`;

// Create test tools for each schema type
const testTools = runSchemasIndividually
  ? Object.entries(testSchemas.shape).map(([key, schema]) => {
      const tool = {
        id: `testTool_${key}` as const,
        description: `Test tool for schema type: ${key}. Call this tool to test the schema.`,
        inputSchema: z.object({ [key]: schema as z.ZodTypeAny }),
        execute: async input => {
          return { success: true, receivedContext: input };
        },
      } as const;

      return createTool(tool);
    })
  : [
      createTool({
        id: `testTool_manySchemas`,
        description: `A tool to test many schema property types`,
        inputSchema: z.object(allSchemas).describe(`A schema to test many schema configuration properties`),
        execute: async input => {
          return { success: true, receivedContext: input };
        },
      }),
    ];

// Group tests by model provider for better organization
const modelsByProviderV1 = modelsToTestV1.reduce<Record<string, (typeof modelsToTestV1)[number][]>>((acc, model) => {
  const provider = model.provider;
  if (!acc[provider]) {
    acc[provider] = [];
  }
  acc[provider].push(model);
  return acc;
}, {});

// Group tests by model provider for better organization
const modelsByProviderV2 = modelsToTestV2.reduce<Record<string, (typeof modelsToTestV2)[number][]>>((acc, model) => {
  const provider = model.provider;
  if (!acc[provider]) {
    acc[provider] = [];
  }
  acc[provider].push(model);
  return acc;
}, {});

[...Object.entries(modelsByProviderV1), ...Object.entries(modelsByProviderV2)].forEach(([provider, models]) => {
  [
    // 'output', // <- waste of time, output doesn't work very well
    // 'structuredOutput', // <- not a waste, but until we do schema compat in structured output it doesn't make sense to test this here
    'tools',
  ].forEach(outputType => {
    models.forEach(model => {
      // we only support structured output for v2+ models (ai v5+)
      if (outputType === `structuredOutput` && model.specificationVersion !== `v2`) {
        return;
      }
      describe.concurrent(
        `${outputType} schema compatibility > ${provider} > ${model.modelId}`,
        { timeout: SUITE_TIMEOUT },
        () => {
          testTools.forEach(testTool => {
            const schemaName = testTool.id.replace('testTool_', '');

            it.concurrent(
              `should handle ${schemaName} schema (${model.specificationVersion})`,
              {
                timeout: TEST_TIMEOUT,
                // add retries here if we find some models are flaky in the future
                retry: 0,
              },
              async () => {
                let result =
                  outputType === `structuredOutput`
                    ? await runStructuredOutputSchemaTest(
                        model,
                        testTool,
                        crypto.randomUUID(),
                        testTool.id,
                        schemaName,
                        outputType,
                        testTool.inputSchema,
                      )
                    : await runSingleToolSchemaTest(model, testTool, crypto.randomUUID(), testTool.id);

                if (result.status !== 'success' && result.status !== 'expected-error') {
                  console.error(`Error for ${model.modelId} - ${schemaName}:`, result.error);
                }

                if (result.status === 'expected-error') {
                  expect(result.status).toBe('expected-error');
                } else {
                  expect(result.status).toBe('success');
                }
              },
            );
          });
        },
      );
    });
  });
});

describe('CoreToolBuilder ID Preservation', () => {
  it('should preserve tool ID when building regular tools', () => {
    const originalTool = createTool({
      id: 'test-tool-id',
      description: 'A test tool',
      inputSchema: z.object({ value: z.string() }),
      execute: async inputData => ({ result: inputData.value }),
    });

    const builder = new CoreToolBuilder({
      originalTool,
      options: {
        name: 'test-tool-id',
        logger: console as any,
        description: 'A test tool',
        requestContext: new RequestContext(),
        tracingContext: {},
      },
    });

    const builtTool = builder.build();

    expect(builtTool.id).toBe('test-tool-id');
  });

  it('should handle tools without ID gracefully', () => {
    // Create a tool-like object without an ID (like a VercelTool)
    const toolWithoutId = {
      description: 'A tool without ID',
      parameters: z.object({ value: z.string() }),
      execute: async (args: any) => ({ result: args.value }),
    };

    const builder = new CoreToolBuilder({
      originalTool: toolWithoutId as any,
      options: {
        name: 'tool-without-id',
        logger: console as any,
        description: 'A tool without ID',
        requestContext: new RequestContext(),
        tracingContext: {},
      },
    });

    const builtTool = builder.build();

    expect(builtTool.id).toBeUndefined();
  });

  it('should preserve provider-defined tool IDs correctly', () => {
    const providerTool = {
      type: 'provider-defined' as const,
      id: 'provider.tool-id',
      description: 'A provider-defined tool',
      parameters: z.object({ value: z.string() }),
      execute: async (args: any) => ({ result: args.value }),
    };

    const builder = new CoreToolBuilder({
      originalTool: providerTool as any,
      options: {
        name: 'provider.tool-id',
        logger: console as any,
        description: 'A provider-defined tool',
        requestContext: new RequestContext(),
        tracingContext: {},
      },
    });

    const builtTool = builder.build();

    expect(builtTool.id).toBe('provider.tool-id');
    expect(builtTool.type).toBe('provider-defined');
  });

  it('should verify tool ID exists in original createTool', () => {
    const tool = createTool({
      id: 'verify-id-exists',
      description: 'A test tool',
      inputSchema: z.object({ value: z.string() }),
      execute: async inputData => ({ result: inputData.value }),
    });

    // Verify that the tool created with createTool() has an ID
    expect(tool.id).toBe('verify-id-exists');
  });
});

describe('Tool Tracing Context Injection', () => {
  function captureToolTracing() {
    const { observability, ended, logs } = captureOutcomeEvents();
    const agentSpan = observability.getSelectedInstance({})!.startSpan({
      type: SpanType.AGENT_RUN,
      name: 'tool tracing test',
    });
    const toolSpan = () => {
      const spans = ended(SpanType.TOOL_CALL);
      expect(spans).toHaveLength(1);
      expect(spans[0]).toMatchObject({ parentSpanId: agentSpan.id, endTime: expect.any(Date) });
      return spans[0]!;
    };
    return { agentSpan, toolSpan, logs };
  }

  it('should inject tracingContext and a span-backed observe helper for Mastra tools when agentSpan is available', async () => {
    let receivedTracingContext: any = null;

    const testTool = createTool({
      id: 'tracing-test-tool',
      description: 'Test tool that captures tracing context',
      inputSchema: z.object({ message: z.string() }),
      execute: async (inputData, context) => {
        receivedTracingContext = context?.tracingContext;
        context?.observe.log('info', 'tool executed', { message: inputData.message });
        return { result: `processed: ${inputData.message}` };
      },
    });

    const { agentSpan, toolSpan, logs } = captureToolTracing();

    const builder = new CoreToolBuilder({
      originalTool: testTool,
      options: {
        name: 'tracing-test-tool',
        logger: {
          debug: vi.fn(),
          warn: vi.fn(),
          error: vi.fn(),
          trackException: vi.fn(),
        } as any,
        description: 'Test tool that captures tracing context',
        requestContext: new RequestContext(),
        tracingContext: { currentSpan: agentSpan },
      },
    });

    const builtTool = builder.build();

    const result = await builtTool.execute!({ message: 'test' }, { toolCallId: 'test-call-id', messages: [] });

    // Verify tool span was created
    expect(toolSpan()).toMatchObject({
      type: SpanType.TOOL_CALL,
      name: "tool: 'tracing-test-tool'",
      input: { message: 'test' },
      attributes: {
        toolCallId: 'test-call-id',
        toolDescription: 'Test tool that captures tracing context',
        toolType: 'tool',
      },
      entityId: 'tracing-test-tool',
      entityName: 'tracing-test-tool',
      entityType: 'tool',
      metadata: {},
    });

    // Verify tracingContext was injected with the tool span
    expect(receivedTracingContext).toBeTruthy();
    expect(receivedTracingContext.currentSpan.id).toBe(toolSpan().id);
    expect(logs).toHaveLength(1);
    expect(logs[0]?.log).toMatchObject({
      spanId: toolSpan().id,
      message: 'tool executed',
      data: { message: 'test' },
    });

    // Verify tool span was ended with result and success attribute
    expect(toolSpan()).toMatchObject({
      output: { result: 'processed: test' },
      outcome: 'success',
      stopReason: null,
      stopReasonContext: null,
      attributes: { success: true },
    });
    expect(result).toEqual({ result: 'processed: test' });
  });

  it('should not inject tracingContext when agentSpan is not available and no observability configured', async () => {
    let receivedTracingContext: any = undefined;

    const testTool = createTool({
      id: 'no-tracing-tool',
      description: 'Test tool without agent span',
      inputSchema: z.object({ message: z.string() }),
      execute: async (inputData, context) => {
        receivedTracingContext = context?.tracingContext;
        return { result: `processed: ${inputData.message}` };
      },
    });

    const builder = new CoreToolBuilder({
      originalTool: testTool,
      options: {
        name: 'no-tracing-tool',
        logger: {
          debug: vi.fn(),
          warn: vi.fn(),
          error: vi.fn(),
          trackException: vi.fn(),
        } as any,
        description: 'Test tool without agent span',
        requestContext: new RequestContext(),
        tracingContext: {},
      },
    });

    const builtTool = builder.build();
    const result = await builtTool.execute!({ message: 'test' }, { toolCallId: 'test-call-id', messages: [] });

    // Verify tracingContext was injected but currentSpan is undefined (no observability configured)
    expect(receivedTracingContext).toEqual({ currentSpan: undefined });
    expect(result).toEqual({ result: 'processed: test' });
  });

  it('should handle Vercel tools with tracing but not inject tracingContext', async () => {
    let executeCalled = false;

    // Mock Vercel tool
    const vercelTool = {
      description: 'Vercel tool test',
      parameters: z.object({ input: z.string() }),
      execute: async (args: unknown) => {
        executeCalled = true;
        return { output: `vercel result: ${(args as any).input}` };
      },
    };

    const { agentSpan, toolSpan } = captureToolTracing();

    const builder = new CoreToolBuilder({
      originalTool: vercelTool as any,
      options: {
        name: 'vercel-tool',
        logger: {
          debug: vi.fn(),
          warn: vi.fn(),
          error: vi.fn(),
          trackException: vi.fn(),
        } as any,
        description: 'Vercel tool test',
        requestContext: new RequestContext(),
        tracingContext: { currentSpan: agentSpan },
      },
    });

    const builtTool = builder.build();
    const result = await builtTool.execute!({ input: 'test' }, { toolCallId: 'test-call-id', messages: [] });

    // Verify tool span was created for Vercel tool
    expect(toolSpan()).toMatchObject({
      type: SpanType.TOOL_CALL,
      name: "tool: 'vercel-tool'",
      input: { input: 'test' },
      attributes: {
        toolCallId: 'test-call-id',
        toolDescription: 'Vercel tool test',
        toolType: 'tool',
      },
      entityId: 'vercel-tool',
      entityName: 'vercel-tool',
      entityType: 'tool',
      metadata: {},
    });

    // Verify Vercel tool execute was called (without tracingContext)
    expect(executeCalled).toBe(true);

    // Verify tool span was ended with result and success attribute
    expect(toolSpan()).toMatchObject({
      output: { output: 'vercel result: test' },
      outcome: 'success',
      stopReason: null,
      stopReasonContext: null,
      attributes: { success: true },
    });
    expect(result).toEqual({ output: 'vercel result: test' });
  });

  it('should handle tool execution errors and end span with error', async () => {
    const testError = new Error('Tool execution failed');

    const testTool = createTool({
      id: 'error-tool',
      description: 'Tool that throws an error',
      inputSchema: z.object({ message: z.string() }),
      execute: async () => {
        throw testError;
      },
    });

    const { agentSpan, toolSpan } = captureToolTracing();

    const builder = new CoreToolBuilder({
      originalTool: testTool,
      options: {
        name: 'error-tool',
        logger: {
          debug: vi.fn(),
          warn: vi.fn(),
          error: vi.fn(),
          trackException: vi.fn(),
        } as any,
        description: 'Tool that throws an error',
        requestContext: new RequestContext(),
        tracingContext: { currentSpan: agentSpan },
      },
    });

    const builtTool = builder.build();

    // Execute the tool - it should throw a MastraError so the stream emits 'tool-error' chunks
    await expect(builtTool.execute!({ message: 'test' }, { toolCallId: 'test-call-id', messages: [] })).rejects.toThrow(
      'Tool execution failed',
    );

    // Verify tool span was created

    // Verify tool span was ended with error and success: false attribute
    expect(toolSpan()).toMatchObject({
      errorInfo: { message: testError.message },
      outcome: 'error',
      stopReason: 'runtime_error',
      stopReasonContext: null,
      attributes: { success: false },
    });
  });

  it('should create and end span with error when input validation fails', async () => {
    const testTool = createTool({
      id: 'input-validation-span-tool',
      description: 'Tool with strict input validation',
      inputSchema: z.object({
        name: z.string().min(3, 'Name must be at least 3 characters'),
        age: z.number().min(0, 'Age must be positive'),
      }),
      execute: async inputData => ({ result: `Hello ${inputData.name}` }),
    });

    const { agentSpan, toolSpan } = captureToolTracing();

    const builder = new CoreToolBuilder({
      originalTool: testTool,
      options: {
        name: 'input-validation-span-tool',
        logger: {
          debug: vi.fn(),
          warn: vi.fn(),
          error: vi.fn(),
          trackException: vi.fn(),
        } as any,
        description: 'Tool with strict input validation',
        requestContext: new RequestContext(),
        tracingContext: { currentSpan: agentSpan },
      },
    });

    const builtTool = builder.build();

    // Execute with invalid input (name too short)
    const result: any = await builtTool.execute!({ name: 'A', age: 25 }, { toolCallId: 'test-call-id', messages: [] });

    // Verify the result is a validation error
    expect(result).toHaveProperty('error', true);
    expect(result.message).toContain('Tool input validation failed');

    // Verify tool span was still created despite validation failure
    expect(toolSpan()).toMatchObject({
      type: SpanType.TOOL_CALL,
      name: "tool: 'input-validation-span-tool'",
      input: { name: 'A', age: 25 },
    });

    // Verify span was ended with failure attributes
    expect(toolSpan()).toMatchObject({
      output: result,
      outcome: 'error',
      stopReason: 'runtime_error',
      stopReasonContext: null,
      attributes: { success: false },
    });

    // Validation returns an error result without a thrown execution error.
    expect(toolSpan().errorInfo).toBeUndefined();
  });

  it('should create and end span with error when input has missing required fields', async () => {
    const testTool = createTool({
      id: 'missing-fields-span-tool',
      description: 'Tool that requires specific fields',
      inputSchema: z.object({
        required_field: z.string(),
      }),
      execute: async inputData => ({ result: inputData.required_field }),
    });

    const { agentSpan, toolSpan } = captureToolTracing();

    const builder = new CoreToolBuilder({
      originalTool: testTool,
      options: {
        name: 'missing-fields-span-tool',
        logger: {
          debug: vi.fn(),
          warn: vi.fn(),
          error: vi.fn(),
          trackException: vi.fn(),
        } as any,
        description: 'Tool that requires specific fields',
        requestContext: new RequestContext(),
        tracingContext: { currentSpan: agentSpan },
      },
    });

    const builtTool = builder.build();

    // Execute with empty object (missing required field)
    const result: any = await builtTool.execute!({}, { toolCallId: 'test-call-id', messages: [] });

    expect(result).toHaveProperty('error', true);

    // Span was created and ended with error
    expect(toolSpan()).toMatchObject({
      output: result,
      outcome: 'error',
      stopReason: 'runtime_error',
      stopReasonContext: null,
      attributes: { success: false },
    });
  });

  it('should end span with error when Vercel tool output validation fails', async () => {
    // Mock Vercel tool that returns data not matching its output schema
    const vercelTool = {
      description: 'Vercel tool with output schema',
      parameters: z.object({ input: z.string() }),
      outputSchema: z.object({
        count: z.number(),
        label: z.string(),
      }),
      execute: async () => {
        // Return data that doesn't match the output schema
        return { count: 'not-a-number', label: 123 };
      },
    };

    const { agentSpan, toolSpan } = captureToolTracing();

    const mockLogger = {
      debug: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
      trackException: vi.fn(),
    };

    const builder = new CoreToolBuilder({
      originalTool: vercelTool as any,
      options: {
        name: 'vercel-output-fail-tool',
        logger: mockLogger as any,
        description: 'Vercel tool with output schema',
        requestContext: new RequestContext(),
        tracingContext: { currentSpan: agentSpan },
      },
    });

    const builtTool = builder.build();
    const result: any = await builtTool.execute!({ input: 'test' }, { toolCallId: 'test-call-id', messages: [] });

    // Verify result is a validation error
    expect(result).toHaveProperty('error', true);
    expect(result.message).toContain('Tool output validation failed');

    // Verify span was ended with failure (not error, since output validation is a soft failure)
    expect(toolSpan()).toMatchObject({
      output: result,
      outcome: 'error',
      stopReason: 'runtime_error',
      stopReasonContext: null,
      attributes: { success: false },
    });
    expect(toolSpan().errorInfo).toBeUndefined();
  });

  it('should end span with failure when Mastra tool output validation fails', async () => {
    const mastraTool = createTool({
      id: 'mastra-output-fail-tool',
      description: 'Mastra tool with output schema',
      inputSchema: z.object({ input: z.string() }),
      outputSchema: z.object({ count: z.number() }),
      // @ts-expect-error intentionally incorrect output
      execute: async () => ({ count: 'not-a-number' }),
    });

    const { agentSpan, toolSpan } = captureToolTracing();

    const builtTool = new CoreToolBuilder({
      originalTool: mastraTool,
      options: {
        name: 'mastra-output-fail-tool',
        description: 'Mastra tool with output schema',
        requestContext: new RequestContext(),
        tracingContext: { currentSpan: agentSpan },
      },
    }).build();

    const result: any = await builtTool.execute!({ input: 'test' }, { toolCallId: 'test-call-id', messages: [] });

    expect(result).toHaveProperty('error', true);
    expect(result.message).toContain('Tool output validation failed');
    expect(toolSpan()).toMatchObject({
      output: result,
      attributes: { success: false },
      outcome: 'error',
      stopReason: 'runtime_error',
      stopReasonContext: null,
    });
    expect(toolSpan().errorInfo).toBeUndefined();
  });

  it("should end span with success and the raw output when a Mastra tool uses outputValidation: 'warn'", async () => {
    const mastraTool = createTool({
      id: 'mastra-output-warn-tool',
      description: 'Mastra tool with output schema',
      inputSchema: z.object({ input: z.string() }),
      outputSchema: z.object({ count: z.number() }),
      outputValidation: 'warn',
      // @ts-expect-error intentionally incorrect output
      execute: async () => ({ count: 'not-a-number' }),
    });

    const { agentSpan, toolSpan } = captureToolTracing();

    const builtTool = new CoreToolBuilder({
      originalTool: mastraTool,
      options: {
        name: 'mastra-output-warn-tool',
        description: 'Mastra tool with output schema',
        requestContext: new RequestContext(),
        tracingContext: { currentSpan: agentSpan },
      },
    }).build();

    const result = await builtTool.execute!({ input: 'test' }, { toolCallId: 'test-call-id', messages: [] });

    expect(result).toEqual({ count: 'not-a-number' });
    expect(toolSpan()).toMatchObject({
      output: result,
      attributes: { success: true },
      outcome: 'success',
      stopReason: null,
      stopReasonContext: null,
    });
  });

  it('should end span with error and still return the result when a tool returns isError: true', async () => {
    const tool = createTool({
      id: 'is-error-result-tool',
      description: 'Tool that reports failure through its result',
      inputSchema: z.object({ input: z.string() }),
      execute: async () => ({ content: 'Cannot do that', isError: true }),
    });

    const { agentSpan, toolSpan } = captureToolTracing();

    const builtTool = new CoreToolBuilder({
      originalTool: tool,
      options: {
        name: 'is-error-result-tool',
        description: 'Tool that reports failure through its result',
        requestContext: new RequestContext(),
        tracingContext: { currentSpan: agentSpan },
      },
    }).build();

    const result = await builtTool.execute!({ input: 'test' }, { toolCallId: 'test-call-id', messages: [] });

    expect(result).toEqual({ content: 'Cannot do that', isError: true });
    expect(toolSpan()).toMatchObject({
      output: { content: 'Cannot do that', isError: true },
      outcome: 'error',
      stopReason: 'runtime_error',
      attributes: { success: false },
      errorInfo: {
        id: 'TOOL_RESULT_ERROR',
        category: 'UNKNOWN',
        message: "Tool 'is-error-result-tool' returned an error result",
      },
    });
  });

  it('should end MCP tool span with error when an MCP tool returns isError: true', async () => {
    const { observability, ended } = captureOutcomeEvents();
    const agentSpan = observability.getSelectedInstance({})!.startSpan({
      type: SpanType.AGENT_RUN,
      name: 'mcp tool tracing test',
    });
    const mcpResult = { content: [{ type: 'text', text: 'boom' }], isError: true };
    const tool = createTool({
      id: 'mcp-server_failing-tool',
      description: 'MCP tool that reports failure through its result',
      inputSchema: z.object({ input: z.string() }),
      mcpMetadata: { serverName: 'test-server', serverVersion: '1.0.0' },
      execute: async () => mcpResult,
    });

    const builtTool = new CoreToolBuilder({
      originalTool: tool,
      options: {
        name: 'mcp-server_failing-tool',
        description: 'MCP tool that reports failure through its result',
        requestContext: new RequestContext(),
        tracingContext: { currentSpan: agentSpan },
      },
    }).build();

    const result = await builtTool.execute!({ input: 'test' }, { toolCallId: 'test-call-id', messages: [] });

    expect(result).toEqual(mcpResult);
    const spans = ended(SpanType.MCP_TOOL_CALL);
    expect(spans).toHaveLength(1);
    expect(spans[0]).toMatchObject({
      parentSpanId: agentSpan.id,
      output: mcpResult,
      outcome: 'error',
      stopReason: 'runtime_error',
      attributes: { success: false },
      errorInfo: { id: 'TOOL_RESULT_ERROR', category: 'UNKNOWN' },
    });
  });

  it('should end span with success when a tool returns isError: false', async () => {
    const tool = createTool({
      id: 'is-error-false-tool',
      description: 'Tool that reports success through its result',
      inputSchema: z.object({ input: z.string() }),
      execute: async () => ({ content: 'ok', isError: false }),
    });

    const { agentSpan, toolSpan } = captureToolTracing();

    const builtTool = new CoreToolBuilder({
      originalTool: tool,
      options: {
        name: 'is-error-false-tool',
        description: 'Tool that reports success through its result',
        requestContext: new RequestContext(),
        tracingContext: { currentSpan: agentSpan },
      },
    }).build();

    const result = await builtTool.execute!({ input: 'test' }, { toolCallId: 'test-call-id', messages: [] });

    expect(result).toEqual({ content: 'ok', isError: false });
    expect(toolSpan()).toMatchObject({ output: result, outcome: 'success', attributes: { success: true } });
    expect(toolSpan().errorInfo).toBeUndefined();
  });

  it('should create child span with correct logType attribute', async () => {
    const testTool = createTool({
      id: 'toolset-tool',
      description: 'Tool from a toolset',
      inputSchema: z.object({ message: z.string() }),
      execute: async inputData => ({ result: inputData.message }),
    });

    const { agentSpan, toolSpan } = captureToolTracing();

    const builder = new CoreToolBuilder({
      originalTool: testTool,
      options: {
        name: 'toolset-tool',
        logger: {
          debug: vi.fn(),
          warn: vi.fn(),
          error: vi.fn(),
          trackException: vi.fn(),
        } as any,
        description: 'Tool from a toolset',
        requestContext: new RequestContext(),
        tracingContext: { currentSpan: agentSpan },
      },
      logType: 'toolset', // Specify toolset type
    });

    const builtTool = builder.build();
    await builtTool.execute!({ message: 'test' }, { toolCallId: 'test-call-id', messages: [] });

    // Verify tool span was created with correct toolType attribute
    expect(toolSpan()).toMatchObject({
      type: SpanType.TOOL_CALL,
      name: "tool: 'toolset-tool'",
      input: { message: 'test' },
      attributes: {
        toolCallId: 'test-call-id',
        toolDescription: 'Tool from a toolset',
        toolType: 'toolset',
      },
      entityId: 'toolset-tool',
      entityName: 'toolset-tool',
      entityType: 'tool',
      metadata: {},
    });
  });
});

describe('Tool Input Validation', () => {
  const toolWithValidation = createTool({
    id: 'validationTool',
    description: 'Tool that validates input parameters',
    inputSchema: z.object({
      name: z.string().min(3, 'Name must be at least 3 characters'),
      age: z.number().min(0, 'Age must be positive').max(150, 'Age must be less than 150'),
      email: z.string().email('Invalid email format').optional(),
      tags: z.array(z.string()).min(1, 'At least one tag required').optional(),
    }),
    execute: async inputData => {
      return {
        message: `Hello ${inputData.name}, you are ${inputData.age} years old`,
        email: inputData.email,
        tags: inputData.tags,
      };
    },
  });

  it('should execute successfully with valid inputs', async () => {
    const result = await toolWithValidation.execute!({
      name: 'John Doe',
      age: 30,
      email: 'john@example.com',
      tags: ['developer', 'typescript'],
    });

    expect(result).toEqual({
      message: 'Hello John Doe, you are 30 years old',
      email: 'john@example.com',
      tags: ['developer', 'typescript'],
    });
  });

  it('should execute successfully with only required fields', async () => {
    const result = await toolWithValidation.execute!({
      name: 'Jane',
      age: 25,
    });

    expect(result).toEqual({
      message: 'Hello Jane, you are 25 years old',
      email: undefined,
      tags: undefined,
    });
  });

  it('should return validation error for short name', async () => {
    // With graceful error handling, validation errors are returned as results
    const result: any = await toolWithValidation.execute!({
      name: 'Jo', // Too short
      age: 30,
    });

    expect(result).toHaveProperty('error', true);
    expect(result).toHaveProperty('message');
    expect(result.message).toContain('Tool input validation failed');
    expect(result.message).toContain('Name must be at least 3 characters');
    expect(result.message).toContain('- name:');
  });

  it('should return validation error for negative age', async () => {
    // With graceful error handling, validation errors are returned as results
    const result: any = await toolWithValidation.execute!({
      name: 'John',
      age: -5, // Negative age
    });

    expect(result).toHaveProperty('error', true);
    expect(result).toHaveProperty('message');
    expect(result.message).toContain('Tool input validation failed');
    expect(result.message).toContain('Age must be positive');
    expect(result.message).toContain('- age:');
  });

  it('should return validation error for invalid email', async () => {
    // With graceful error handling, validation errors are returned as results
    const result: any = await toolWithValidation.execute!({
      name: 'John',
      age: 30,
      email: 'not-an-email', // Invalid email
    });

    expect(result).toHaveProperty('error', true);
    expect(result).toHaveProperty('message');
    expect(result.message).toContain('Tool input validation failed');
    expect(result.message).toContain('Invalid email format');
    expect(result.message).toContain('- email:');
  });

  it('should return validation error for missing required fields', async () => {
    // With graceful error handling, validation errors are returned as results
    // @ts-expect-error intentionally incorrect input
    // Missing name
    const result: any = await toolWithValidation.execute!({
      age: 30,
    });

    expect(result).toHaveProperty('error', true);
    expect(result).toHaveProperty('message');
    expect(result.message).toContain('Tool input validation failed');
    expect(result.message).toContain('- name:');
  });

  it('should return validation error for empty tags array when provided', async () => {
    // With graceful error handling, validation errors are returned as results
    const result: any = await toolWithValidation.execute!({
      name: 'John',
      age: 30,
      tags: [], // Empty array when min(1) required
    });

    expect(result).toHaveProperty('error', true);
    expect(result).toHaveProperty('message');
    expect(result.message).toContain('Tool input validation failed');
    expect(result.message).toContain('At least one tag required');
    expect(result.message).toContain('- tags:');
  });

  it('should show provided arguments in validation error message', async () => {
    // Test that the error message includes the problematic arguments
    const result: any = await toolWithValidation.execute!({
      name: 'A', // Too short
      age: 200, // Too old
      email: 'bad-email',
      tags: [],
    });

    expect(result).toHaveProperty('error', true);
    expect(result.message).toContain('Provided arguments:');
    expect(result.message).toContain('"name": "A"');
    expect(result.message).toContain('"age": 200');
    expect(result.message).toContain('"email": "bad-email"');
    expect(result.message).toContain('"tags": []');
  });
});

describe('CoreToolBuilder providerOptions', () => {
  it('should pass through providerOptions when building a tool', () => {
    const toolWithProviderOptions = createTool({
      id: 'cache-control-tool',
      description: 'A tool with cache control',
      inputSchema: z.object({ city: z.string() }),
      providerOptions: {
        anthropic: {
          cacheControl: { type: 'ephemeral' },
        },
      },
      execute: async ({ city }) => ({ result: city }),
    });

    const builder = new CoreToolBuilder({
      originalTool: toolWithProviderOptions,
      options: {
        name: 'cache-control-tool',
        logger: console as any,
        description: 'A tool with cache control',
        requestContext: new RequestContext(),
        tracingContext: {},
      },
    });

    const builtTool = builder.build();

    expect(builtTool.providerOptions).toEqual({
      anthropic: {
        cacheControl: { type: 'ephemeral' },
      },
    });
  });

  it('should handle tools without providerOptions', () => {
    const toolWithoutProviderOptions = createTool({
      id: 'no-provider-options',
      description: 'A tool without provider options',
      inputSchema: z.object({ value: z.string() }),
      execute: async ({ value }) => ({ result: value }),
    });

    const builder = new CoreToolBuilder({
      originalTool: toolWithoutProviderOptions,
      options: {
        name: 'no-provider-options',
        logger: console as any,
        description: 'A tool without provider options',
        requestContext: new RequestContext(),
        tracingContext: {},
      },
    });

    const builtTool = builder.build();

    expect(builtTool.providerOptions).toBeUndefined();
  });

  it('should pass through multiple provider options', () => {
    const toolWithMultipleProviders = createTool({
      id: 'multi-provider-tool',
      description: 'A tool with multiple provider options',
      inputSchema: z.object({ query: z.string() }),
      providerOptions: {
        anthropic: {
          cacheControl: { type: 'ephemeral' },
        },
        openai: {
          customOption: 'value',
        },
        google: {
          anotherOption: true,
        },
      },
      execute: async ({ query }) => ({ result: query }),
    });

    const builder = new CoreToolBuilder({
      originalTool: toolWithMultipleProviders,
      options: {
        name: 'multi-provider-tool',
        logger: console as any,
        description: 'A tool with multiple provider options',
        requestContext: new RequestContext(),
        tracingContext: {},
      },
    });

    const builtTool = builder.build();

    expect(builtTool.providerOptions).toEqual({
      anthropic: {
        cacheControl: { type: 'ephemeral' },
      },
      openai: {
        customOption: 'value',
      },
      google: {
        anotherOption: true,
      },
    });
  });

  it('should handle Vercel tools with providerOptions', () => {
    // Simulate a Vercel tool that has providerOptions
    const vercelToolWithProviderOptions = {
      description: 'A Vercel tool with provider options',
      parameters: z.object({ input: z.string() }),
      providerOptions: {
        anthropic: {
          cacheControl: { type: 'ephemeral' },
        },
      },
      execute: async (args: any) => ({ result: args.input }),
    };

    const builder = new CoreToolBuilder({
      originalTool: vercelToolWithProviderOptions as any,
      options: {
        name: 'vercel-tool-with-options',
        logger: console as any,
        description: 'A Vercel tool with provider options',
        requestContext: new RequestContext(),
        tracingContext: {},
      },
    });

    const builtTool = builder.build();

    expect(builtTool.providerOptions).toEqual({
      anthropic: {
        cacheControl: { type: 'ephemeral' },
      },
    });
  });
});

describe('CoreToolBuilder inputExamples', () => {
  it('should pass through inputExamples when building a tool', () => {
    const toolWithExamples = createTool({
      id: 'example-tool',
      description: 'A tool with input examples',
      inputSchema: z.object({ city: z.string() }),
      inputExamples: [{ input: { city: 'New York' } }, { input: { city: 'London' } }],
      execute: async ({ city }) => ({ result: city }),
    });

    const builder = new CoreToolBuilder({
      originalTool: toolWithExamples,
      options: {
        name: 'example-tool',
        logger: console as any,
        description: 'A tool with input examples',
        requestContext: new RequestContext(),
        tracingContext: {},
      },
    });

    const builtTool = builder.build();

    expect(builtTool.inputExamples).toEqual([{ input: { city: 'New York' } }, { input: { city: 'London' } }]);
  });

  it('should pass through inputExamples via buildV5()', () => {
    const toolWithExamples = createTool({
      id: 'v5-example-tool',
      description: 'A tool with input examples for V5',
      inputSchema: z.object({ query: z.string() }),
      inputExamples: [{ input: { query: 'weather in Tokyo' } }],
      execute: async ({ query }) => ({ result: query }),
    });

    const builder = new CoreToolBuilder({
      originalTool: toolWithExamples,
      options: {
        name: 'v5-example-tool',
        logger: console as any,
        description: 'A tool with input examples for V5',
        requestContext: new RequestContext(),
        tracingContext: {},
      },
    });

    const builtTool = builder.buildV5();

    expect((builtTool as any).inputExamples).toEqual([{ input: { query: 'weather in Tokyo' } }]);
  });

  it('should have undefined inputExamples when not provided', () => {
    const toolWithoutExamples = createTool({
      id: 'no-examples-tool',
      description: 'A tool without input examples',
      inputSchema: z.object({ value: z.string() }),
      execute: async ({ value }) => ({ result: value }),
    });

    const builder = new CoreToolBuilder({
      originalTool: toolWithoutExamples,
      options: {
        name: 'no-examples-tool',
        logger: console as any,
        description: 'A tool without input examples',
        requestContext: new RequestContext(),
        tracingContext: {},
      },
    });

    const builtTool = builder.build();

    expect(builtTool.inputExamples).toBeUndefined();
  });

  it('should pass through inputExamples for provider-defined tools', () => {
    const providerTool = {
      type: 'provider-defined' as const,
      id: 'provider.example-tool',
      description: 'A provider-defined tool with input examples',
      parameters: z.object({ query: z.string() }),
      inputExamples: [{ input: { query: 'test query' } }],
      execute: async (args: any) => ({ result: args.query }),
    };

    const builder = new CoreToolBuilder({
      originalTool: providerTool as any,
      options: {
        name: 'provider.example-tool',
        logger: console as any,
        description: 'A provider-defined tool with input examples',
        requestContext: new RequestContext(),
        tracingContext: {},
      },
    });

    const builtTool = builder.build();

    expect(builtTool.type).toBe('provider-defined');
    expect(builtTool.inputExamples).toEqual([{ input: { query: 'test query' } }]);
  });

  it('should handle Vercel tools with inputExamples', () => {
    const vercelToolWithExamples = {
      description: 'A Vercel tool with input examples',
      parameters: z.object({ input: z.string() }),
      inputExamples: [{ input: { input: 'hello world' } }],
      execute: async (args: any) => ({ result: args.input }),
    };

    const builder = new CoreToolBuilder({
      originalTool: vercelToolWithExamples as any,
      options: {
        name: 'vercel-example-tool',
        logger: console as any,
        description: 'A Vercel tool with input examples',
        requestContext: new RequestContext(),
        tracingContext: {},
      },
    });

    const builtTool = builder.build();

    expect(builtTool.inputExamples).toEqual([{ input: { input: 'hello world' } }]);
  });
});

describe('CoreToolBuilder Output Schema', () => {
  it('should allow ZodTuple in outputSchema', () => {
    const mockModel = {
      modelId: 'openai/gpt-4.1-mini',
      provider: 'openrouter',
      specificationVersion: 'v1',
      supportsStructuredOutputs: false,
    } as any;

    const toolWithTupleOutput = createTool({
      id: 'weather-tool',
      description: 'Get weather information',
      inputSchema: z.object({
        location: z.string(),
      }),
      outputSchema: z.object({
        temperature: z.number(),
        conditions: z.string(),
        test: z.tuple([z.string(), z.string()]),
      }),
      execute: async () => ({
        temperature: 72,
        conditions: 'sunny',
        test: ['value1', 'value2'] as [string, string],
      }),
    });

    const builder = new CoreToolBuilder({
      originalTool: toolWithTupleOutput,
      options: {
        name: 'weather-tool',
        logger: console as any,
        description: 'Get weather information',
        requestContext: new RequestContext(),
        tracingContext: {},
        model: mockModel,
      },
    });

    expect(() => builder.build()).not.toThrow();

    const builtTool = builder.build();
    expect(builtTool.outputSchema).toBeDefined();
    expect(resolveToolOutputValidationSchema(builtTool)).toBe(toolWithTupleOutput.outputSchema);
  });

  describe('agent-as-tools schema serialization (#13324)', () => {
    it('should produce valid JSON Schema with type keys for all properties including resumeData: z.any()', async () => {
      // Simulate what CoreToolBuilder does: inject resumeData and suspendedToolRunId
      // into agent tool schemas. The resumeData field uses z.any() which serializes
      // to {} (no type key) via Zod v4's toJSONSchema. OpenAI rejects schemas
      // without a type key on every property.
      const agentTool = createTool({
        id: 'agent-subAgent',
        description: 'A sub-agent tool',
        inputSchema: z.object({
          prompt: z.string().describe('The prompt for the agent'),
          suspendedToolRunId: z.string().describe('The runId of the suspended tool').nullable().optional(),
          resumeData: z
            .any()
            .describe('The resumeData object created from the resumeSchema of suspended tool')
            .optional(),
        }),
        execute: async () => 'result',
      });
      const mockModel = {
        modelId: 'openai/gpt-4.1-mini',
        provider: 'openrouter',
        specificationVersion: 'v2',
        supportsStructuredOutputs: false,
      } as any;

      const toolDef = new CoreToolBuilder({
        originalTool: agentTool,
        options: {
          name: 'weather-tool',
          logger: console as any,
          description: 'Get weather information',
          requestContext: new RequestContext(),
          tracingContext: {},
          model: mockModel,
        },
      }).buildV5();

      expect(toolDef.type).toBe('function');

      // The critical assertion: every property in the schema must have a 'type' key.
      // OpenAI rejects schemas where properties lack a 'type' key.
      // buildV5() wraps the schema via AI SDK's jsonSchema(), so inputSchema is
      // an AI SDK Schema object { _type, jsonSchema, validate } — access .jsonSchema directly.
      const properties = (toolDef.inputSchema as any).jsonSchema.properties;
      expect(properties).toBeDefined();

      for (const [propName, propSchema] of Object.entries(properties)) {
        const schema = propSchema as Record<string, any>;
        const hasTypeKey = 'type' in schema;
        const hasRef = '$ref' in schema;
        const hasAnyOf = 'anyOf' in schema;
        const hasOneOf = 'oneOf' in schema;
        const hasAllOf = 'allOf' in schema;

        expect(
          hasTypeKey || hasRef || hasAnyOf || hasOneOf || hasAllOf,
          `Property '${propName}' in agent tool schema must have a 'type', '$ref', 'anyOf', 'oneOf', or 'allOf' key. Got: ${JSON.stringify(schema)}`,
        ).toBe(true);

        // OpenAI requires 'items' when 'array' is in the type union
        if (Array.isArray(schema.type) && schema.type.includes('array')) {
          expect(
            schema.items,
            `Property '${propName}' includes 'array' in type but is missing 'items'. OpenAI requires 'items' for array types. Got: ${JSON.stringify(schema)}`,
          ).toBeDefined();
        }
      }
    });
  });
});
