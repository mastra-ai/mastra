import { AnthropicSchemaCompatLayer, isStandardSchemaWithJSON } from '@mastra/schema-compat';
import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod/v4';
import { RequestContext } from '../../request-context';
import { createTool } from '../tool';
import type { ToolAction } from '../types';
import { resolveToolOutputValidationSchema, validateToolInput } from '../validation';
import { CoreToolBuilder } from './builder';

const haikuModelConfig = {
  provider: 'anthropic',
  modelId: 'claude-3.5-haiku-20241022',
  specificationVersion: 'v4' as const,
  supportsStructuredOutputs: false,
} as const;

function buildCoreTool(
  tool: ToolAction<any, any>,
  name: string,
  model: typeof haikuModelConfig | Record<string, unknown>,
  toolSchemaCompat?: boolean,
) {
  return new CoreToolBuilder({
    originalTool: tool,
    options: {
      name,
      model: model as any,
      toolSchemaCompat,
      requestContext: new RequestContext(),
    },
  }).build();
}

describe('CoreToolBuilder - Schema Compatibility in Validation', () => {
  it('createTool execute path skips author-schema re-validation after CoreToolBuilder compat validation', async () => {
    const execute = vi.fn(async ({ text }: { text: string }) => ({ success: true, text }));
    const shortTextTool = createTool({
      id: 'short-text-tool',
      description: 'Tool created via createTool',
      inputSchema: z.object({
        text: z.string().min(20),
      }),
      execute,
    });

    const coreTool = buildCoreTool(shortTextTool, 'shortTextTool', haikuModelConfig);
    const executeResult = await coreTool.execute?.(
      { text: 'Short text' },
      {
        abortSignal: new AbortController().signal,
        toolCallId: 'call-create-tool',
        messages: [],
      },
    );

    expect(executeResult).not.toHaveProperty('error');
    expect(executeResult).toEqual({ success: true, text: 'Short text' });
    expect(execute).toHaveBeenCalledTimes(1);
  });

  it('does not invoke class-based Standard Schemas as lazy factories (#27265)', async () => {
    const jsonSchema = {
      type: 'object',
      properties: { query: { type: 'string' } },
      required: ['query'],
      additionalProperties: false,
    };
    // Mimics Effect `Schema.Class(...).pipe(Schema.toStandardSchemaV1, Schema.toStandardJSONSchemaV1)`:
    // an ES class constructor carrying Standard Schema metadata.
    class Input {
      static '~standard' = {
        version: 1 as const,
        vendor: 'effect',
        validate: (value: unknown) =>
          typeof (value as any)?.query === 'string'
            ? { value }
            : { issues: [{ message: 'query must be a string', path: ['query'] }] },
        jsonSchema: { input: () => jsonSchema, output: () => jsonSchema },
      };
    }
    expect(isStandardSchemaWithJSON(Input)).toBe(true);
    expect(resolveToolOutputValidationSchema({ outputSchema: Input })).toBe(Input);

    const tool: ToolAction<any, any> = {
      id: 'class_probe',
      description: 'Return the supplied query',
      inputSchema: Input as any,
      outputSchema: Input as any,
      execute: async ({ query }) => ({ query }),
    };

    for (const model of [haikuModelConfig, { provider: 'openai', modelId: 'gpt-4.1', specificationVersion: 'v2' }]) {
      const coreTool = buildCoreTool(tool, 'class_probe', model);
      const options = { abortSignal: new AbortController().signal, toolCallId: 'call-class', messages: [] };
      expect(await coreTool.execute?.({ query: 'test' }, options)).toEqual({ query: 'test' });
      expect(await coreTool.execute?.({ query: 1 }, options)).toHaveProperty('error', true);
    }
  });

  it('processToCompatSchema accepts short strings on Haiku after stripping min/max', () => {
    const inputSchema = z.object({ text: z.string().min(20) });
    expect(isStandardSchemaWithJSON(inputSchema)).toBe(true);

    const layer = new AnthropicSchemaCompatLayer(haikuModelConfig as any);
    const shortInput = { text: 'Short text' };

    const viaCompatSchema = layer.processToCompatSchema(inputSchema);
    expect(validateToolInput(viaCompatSchema, shortInput, 'regression').error).toBeUndefined();
  });

  it('preserves cross-field refine rejection on Haiku compat validation', async () => {
    const inputSchema = z
      .object({
        start: z.number(),
        end: z.number(),
      })
      .refine(value => value.end > value.start);

    const tool: ToolAction<any, any> = {
      id: 'range-tool',
      description: 'Validates start/end range',
      inputSchema,
      execute: async ({ start, end }) => ({ start, end }),
    };

    const coreTool = buildCoreTool(tool, 'range-tool', haikuModelConfig);
    const executeResult = await coreTool.execute?.(
      { start: 10, end: 1 },
      {
        abortSignal: new AbortController().signal,
        toolCallId: 'test-call-id',
        messages: [],
      },
    );

    expect(executeResult).toHaveProperty('error', true);
  });

  it('keeps default fields optional in LLM-facing required array on Haiku', () => {
    const inputSchema = z.object({
      req: z.string(),
      def: z.string().default('hi'),
      opt: z.number().optional(),
    });

    const coreTool = buildCoreTool(
      {
        id: 'defaults-tool',
        description: 'Defaults tool',
        inputSchema,
        execute: async () => ({}),
      },
      'defaults-tool',
      haikuModelConfig,
    );

    const llmJsonSchema = (coreTool.parameters as { jsonSchema?: { required?: string[] } }).jsonSchema;
    expect(llmJsonSchema?.required).toEqual(['req']);
  });

  it('accepts omitted optional fields on o4-mini via processToCompatSchema validation', async () => {
    const execute = vi.fn(async (input: { a: string; b?: string }) => input);
    const tool = createTool({
      id: 'optional-o4-tool',
      description: 'Optional field tool',
      inputSchema: z.object({
        a: z.string(),
        b: z.string().optional(),
      }),
      execute,
    });

    const coreTool = buildCoreTool(tool, 'optional-o4-tool', {
      provider: 'openai',
      modelId: 'o4-mini',
      specificationVersion: 'v4',
      supportsStructuredOutputs: true,
    });

    const executeResult = await coreTool.execute?.(
      { a: 'x' },
      {
        abortSignal: new AbortController().signal,
        toolCallId: 'optional-o4',
        messages: [],
      },
    );

    expect(executeResult).not.toHaveProperty('error');
    expect(execute).toHaveBeenCalledWith({ a: 'x', b: undefined }, expect.any(Object));
  });

  it('accepts omitted default fields on o4-mini and applies defaults via compat validation', async () => {
    const execute = vi.fn(async (input: { a: string; c: string }) => input);
    const tool = createTool({
      id: 'default-o4-tool',
      description: 'Default field tool',
      inputSchema: z.object({
        a: z.string(),
        c: z.string().default('fallback'),
      }),
      execute,
    });

    const coreTool = buildCoreTool(tool, 'default-o4-tool', {
      provider: 'openai',
      modelId: 'o4-mini',
      specificationVersion: 'v4',
      supportsStructuredOutputs: true,
    });

    const executeResult = await coreTool.execute?.(
      { a: 'x' },
      {
        abortSignal: new AbortController().signal,
        toolCallId: 'default-o4',
        messages: [],
      },
    );

    expect(executeResult).not.toHaveProperty('error');
    expect(execute).toHaveBeenCalledWith({ a: 'x', c: 'fallback' }, expect.any(Object));
  });

  it('coerces string input to number on o4-mini without rejecting at validation', async () => {
    const execute = vi.fn(async ({ a }: { a: number }) => ({ a }));
    const tool = createTool({
      id: 'coerce-o4-tool',
      description: 'Coerce number field',
      inputSchema: z.object({
        a: z.coerce.number(),
      }),
      execute,
    });

    const coreTool = buildCoreTool(tool, 'coerce-o4-tool', {
      provider: 'openai',
      modelId: 'o4-mini',
      specificationVersion: 'v4',
      supportsStructuredOutputs: true,
    });

    const executeResult = await coreTool.execute?.(
      { a: '42' },
      {
        abortSignal: new AbortController().signal,
        toolCallId: 'coerce-o4',
        messages: [],
      },
    );

    expect(executeResult).not.toHaveProperty('error');
    expect(executeResult).toEqual({ a: 42 });
    expect(execute).toHaveBeenCalledWith({ a: 42 }, expect.any(Object));
  });

  it('coerces string input to number on gemini-2.0-flash-lite without rejecting at validation', async () => {
    const execute = vi.fn(async ({ a }: { a: number }) => ({ a }));
    const tool = createTool({
      id: 'coerce-gemini-tool',
      description: 'Coerce number field',
      inputSchema: z.object({
        a: z.coerce.number(),
      }),
      execute,
    });

    const coreTool = buildCoreTool(tool, 'coerce-gemini-tool', {
      provider: 'google',
      modelId: 'gemini-2.0-flash-lite',
      specificationVersion: 'v4',
      supportsStructuredOutputs: false,
    });

    const executeResult = await coreTool.execute?.(
      { a: '42' },
      {
        abortSignal: new AbortController().signal,
        toolCallId: 'coerce-gemini',
        messages: [],
      },
    );

    expect(executeResult).not.toHaveProperty('error');
    expect(executeResult).toEqual({ a: 42 });
    expect(execute).toHaveBeenCalledWith({ a: 42 }, expect.any(Object));
  });

  it('builds Haiku tools with z.tuple input schemas without throwing', () => {
    const tool = createTool({
      id: 'tuple-tool',
      description: 'Tuple input tool',
      inputSchema: z.tuple([z.string(), z.number()]),
      execute: async () => ({ ok: true }),
    });

    expect(() => buildCoreTool(tool, 'tuple-tool', haikuModelConfig)).not.toThrow();
  });

  it('strips string minLength from LLM-facing parameters and execute validation on Haiku', async () => {
    const inputSchema = z.object({
      message: z.string().min(10).describe('A message with minimum 10 characters'),
    });

    const tool: ToolAction<any, any> = {
      id: 'test-tool',
      description: 'A test tool with string constraints',
      inputSchema,
      execute: async ({ message }) => ({ result: `Received: ${message}` }),
    };

    const coreTool = buildCoreTool(tool, 'test-tool', haikuModelConfig);
    const llmJsonSchema = (coreTool.parameters as { jsonSchema?: { properties?: Record<string, unknown> } }).jsonSchema;
    const messageProp = llmJsonSchema?.properties?.message as { minLength?: number } | undefined;

    expect(messageProp?.minLength).toBeUndefined();

    const executeResult = await coreTool.execute?.(
      { message: 'Hi there' },
      {
        abortSignal: new AbortController().signal,
        toolCallId: 'test-call-id',
        messages: [],
      },
    );

    expect(executeResult).not.toHaveProperty('error');
    expect(executeResult).toEqual({ result: 'Received: Hi there' });
  });

  it('still rejects invalid tool input on Haiku after compat transformation', async () => {
    const inputSchema = z.object({
      message: z.string().min(10),
    });

    const tool: ToolAction<any, any> = {
      id: 'test-tool',
      description: 'Reject invalid shapes',
      inputSchema,
      execute: async ({ message }) => ({ message }),
    };

    const coreTool = buildCoreTool(tool, 'test-tool', haikuModelConfig);

    const wrongType = await coreTool.execute?.(
      { message: 123 },
      {
        abortSignal: new AbortController().signal,
        toolCallId: 'test-call-id',
        messages: [],
      },
    );
    expect(wrongType).toHaveProperty('error', true);

    const missingField = await coreTool.execute?.(
      {},
      {
        abortSignal: new AbortController().signal,
        toolCallId: 'test-call-id',
        messages: [],
      },
    );
    expect(missingField).toHaveProperty('error', true);
  });

  it('preserves original constraints when no schema compat layer applies', async () => {
    const inputSchema = z.object({
      message: z.string().min(10),
    });

    const tool: ToolAction<any, any> = {
      id: 'test-tool',
      description: 'No compat layers',
      inputSchema,
      execute: async ({ message }) => ({ message }),
    };

    const coreTool = buildCoreTool(tool, 'test-tool', {
      provider: 'local',
      modelId: 'local-test-model',
      specificationVersion: 'v4',
      supportsStructuredOutputs: false,
    });

    const executeResult = await coreTool.execute?.(
      { message: 'short' },
      {
        abortSignal: new AbortController().signal,
        toolCallId: 'test-call-id',
        messages: [],
      },
    );

    expect(executeResult).toHaveProperty('error', true);
    expect((executeResult as { message?: string }).message).toMatch(/validation failed/i);
  });

  it('should use schema-compat transformed schema for BOTH LLM parameters AND validation', async () => {
    // Create a tool with string min constraint
    const inputSchema = z.object({
      message: z.string().min(10).describe('A message with minimum 10 characters'),
    });

    const toolWithConstraints: ToolAction<any, any> = {
      id: 'test-tool',
      description: 'A test tool with string constraints',
      inputSchema,
      execute: async (input: z.infer<typeof inputSchema>) => {
        const { message } = input;
        return { result: `Received: ${message}` };
      },
    };

    // Create a model config that requires schema transformation (Claude 3.5 Haiku strips min/max from strings)
    const modelConfig = haikuModelConfig;

    const coreTool = new CoreToolBuilder({
      originalTool: toolWithConstraints,
      options: {
        name: 'test-tool',
        model: modelConfig as any,
        requestContext: new RequestContext(),
      },
    }).build();

    // ASSERTION 1: The parameters sent to the LLM should be transformed
    // (Claude 3.5 Haiku compatibility layer removes min/max constraints from strings)
    const anthropicLayer = new AnthropicSchemaCompatLayer(modelConfig as any);

    // The original schema has a min constraint
    const originalSchema = inputSchema;
    const messageField = originalSchema.shape.message as z.ZodString;
    // Zod v4 uses class instances for checks instead of plain objects
    // Check by looking for the MinLength check class
    const hasMinCheck =
      messageField._def.checks?.some(
        (check: any) =>
          check.constructor?.name === '$ZodCheckMinLength' || (check.kind === 'min' && check.value === 10),
      ) ?? false;
    expect(hasMinCheck).toBe(true);

    // The transformed schema should NOT have the min constraint (for Claude 3.5 Haiku)
    // This is what the LLM sees
    const transformedSchema = anthropicLayer.processZodType(originalSchema);
    const transformedMessageField = (transformedSchema as any).shape.message as z.ZodString;

    // Zod v4 uses class instances for checks instead of plain objects
    const hasMinCheckAfterTransform =
      transformedMessageField._def.checks?.some(
        (check: any) => check.constructor?.name === '$ZodCheckMinLength' || check.kind === 'min',
      ) ?? false;
    expect(hasMinCheckAfterTransform).toBe(false);

    // ASSERTION 2: Validation must use the same transformed schema the LLM saw

    // Simulate what happens when the LLM calls the tool with a short string (< 10 chars)
    // The LLM was told there's no minimum, so it might send a short string
    const shortMessage = 'Hi there'; // Only 8 characters, less than the original min of 10

    const executeResult = await coreTool.execute?.(
      { message: shortMessage },
      {
        abortSignal: new AbortController().signal,
        toolCallId: 'test-call-id',
        messages: [],
      },
    );

    expect(executeResult).not.toHaveProperty('error');
    expect(executeResult).toHaveProperty('result');
    expect(executeResult.result).toBe('Received: Hi there');
  });

  it('should validate against transformed schema for number constraints with Anthropic', async () => {
    // Create a tool with number constraints
    const inputSchema2 = z.object({
      age: z.number().min(18).max(100).describe('Age between 18 and 100'),
    });

    const toolWithNumberConstraints: ToolAction<any, any> = {
      id: 'number-tool',
      description: 'A test tool with number constraints',
      inputSchema: inputSchema2,
      execute: async (input: z.infer<typeof inputSchema2>) => {
        const { age } = input;
        return { result: `Age: ${age}` };
      },
    };

    const modelConfig = {
      provider: 'anthropic',
      modelId: 'claude-3-opus-20240229',
      specificationVersion: 'v2' as const,
      supportsStructuredOutputs: false,
    };

    const builder = new CoreToolBuilder({
      originalTool: toolWithNumberConstraints,
      options: {
        name: 'number-tool',
        model: modelConfig as any,
        requestContext: new RequestContext(),
      },
    });

    const coreTool = builder.build();

    // Anthropic's schema compat layer transforms number constraints
    // The LLM receives a schema without strict min/max enforcement

    const executeResult = await coreTool.execute?.(
      { age: 25 },
      {
        abortSignal: new AbortController().signal,
        toolCallId: 'test-call-id',
        messages: [],
      },
    );

    expect(executeResult).not.toHaveProperty('error');
    expect(executeResult).toHaveProperty('result');
  });

  it('validates short strings when Anthropic Haiku strips string min constraints from the LLM schema', async () => {
    const inputSchema4 = z.object({
      text: z.string().min(20).describe('Text with minimum 20 characters'),
    });

    const toolWithMinConstraint: ToolAction<any, any> = {
      id: 'bug-demo-tool',
      description: 'Demonstrates the validation bug',
      inputSchema: inputSchema4,
      execute: async (input: z.infer<typeof inputSchema4>) => {
        const { text } = input;
        return { success: true, text };
      },
    };

    const modelConfig = {
      provider: 'anthropic',
      modelId: 'claude-3.5-haiku-20241022',
      specificationVersion: 'v4' as const,
      supportsStructuredOutputs: false,
    };

    const builder = new CoreToolBuilder({
      originalTool: toolWithMinConstraint,
      options: {
        name: 'bug-demo-tool',
        model: modelConfig as any,
        requestContext: new RequestContext(),
      },
    });

    const coreTool = builder.build();

    // The LLM receives a schema WITHOUT the min(20) constraint
    // So it might send a string with only 10 characters
    const shortText = 'Short text'; // Only 10 characters

    const executeResult = await coreTool.execute?.(
      { text: shortText },
      {
        abortSignal: new AbortController().signal,
        toolCallId: 'test-call-id',
        messages: [],
      },
    );

    expect(executeResult).not.toHaveProperty('error');
    expect(executeResult).toEqual({
      success: true,
      text: shortText,
    });
  });

  it('should handle OpenAI o3 reasoning model converting optional to nullable (working memory bug)', async () => {
    // This reproduces the exact bug reported by the user with updateWorkingMemory tool
    // OpenAI o3 converts .optional() to .nullable(), then sends null, but validation
    // was checking against the original schema which expects string | undefined
    const inputSchema5 = z.object({
      newMemory: z.string().describe('New memory to add'),
      searchString: z.string().optional().describe('Optional search string'),
      updateReason: z.string().describe('Reason for update'),
    });

    const updateWorkingMemoryTool: ToolAction<any, any> = {
      id: 'updateWorkingMemory',
      description: 'Update working memory',
      inputSchema: inputSchema5,
      execute: async (input: z.infer<typeof inputSchema5>) => {
        const { newMemory, searchString, updateReason } = input;
        return { success: true, newMemory, searchString, updateReason };
      },
    };

    const modelConfig = {
      provider: 'openai',
      modelId: 'o3-mini',
      specificationVersion: 'v4' as const,
      supportsStructuredOutputs: true,
    };

    const builder = new CoreToolBuilder({
      originalTool: updateWorkingMemoryTool,
      options: {
        name: 'updateWorkingMemory',
        model: modelConfig as any,
        requestContext: new RequestContext(),
      },
    });

    const coreTool = builder.build();

    // OpenAI o3 converts .optional() to .nullable() via OpenAIReasoningSchemaCompatLayer
    // So the LLM sends null instead of undefined for optional fields
    const newMemoryValue = '#User\n- First Name: Randy\n- Last Name: Lynn';
    const executeResult = await coreTool.execute?.(
      {
        newMemory: newMemoryValue,
        searchString: null, // LLM sends null because schema was converted to nullable
        updateReason: 'append-new-memory',
      },
      {
        abortSignal: new AbortController().signal,
        toolCallId: 'call_W84bP8Lo2qCwIYe03QDLCgTJ',
        messages: [],
      },
    );

    // Compat validation coerces null back to undefined for optional fields
    expect(executeResult).not.toHaveProperty('error');
    expect(executeResult).toEqual({
      success: true,
      newMemory: newMemoryValue,
      searchString: undefined,
      updateReason: 'append-new-memory',
    });
  });

  it.skip('should respect structured outputs for v2 models and preserve enums/constraints', async () => {
    const category = z.enum(['book', 'device']).describe('Inventory category');

    const inputSchema = z
      .object({
        category: category.optional().describe('Inventory category'),
        price: z.number().min(1).describe('Unit price'),
        label: z
          .string()
          .trim()
          .optional()
          .transform(v => v?.toLowerCase())
          .describe('Optional label'),
      })
      .describe('Inventory search filters');

    const toolWithEnum: ToolAction<any, any> = {
      id: 'v2-structured-tool',
      description: 'Tool with enum and min constraint',
      inputSchema,
      execute: async (input: z.infer<typeof inputSchema>) => {
        return { ok: true, received: input };
      },
    };

    const v2ModelConfig = {
      provider: 'openai',
      modelId: 'gpt-4o-mini',
      specificationVersion: 'v2' as const,
      supportsStructuredOutputs: true,
    };

    const builder = new CoreToolBuilder({
      originalTool: toolWithEnum,
      options: {
        name: 'v2-structured-tool',
        model: v2ModelConfig as any,
        requestContext: new RequestContext(),
      },
    });

    const coreTool = builder.build();

    // Ensure the parameters we send to the LLM are not empty objects
    const params = coreTool.parameters as any;
    const props = params.properties || {};

    expect(Object.keys(props)).toEqual(['category', 'price', 'label']);
    const requiredFields = params?.required || [];
    // Zod v4: .optional().transform() chains lose optional info during JSON Schema conversion
    // The transform wrapper becomes the outer type, so 'label' appears as required
    // This is a known limitation in Zod v4's toJSONSchema() implementation
    expect(requiredFields).toEqual(['price', 'label']);

    // Ensure the enum/type details survive schema compat
    const categoryProp = props.category;
    const priceProp = props.price;
    const labelProp = props.label;

    expect(categoryProp).toBeDefined();
    expect(categoryProp.type).toBe('string');
    expect(categoryProp.enum).toEqual(['book', 'device']);

    expect(priceProp).toBeDefined();
    expect(priceProp.type).toBe('number');
    expect(priceProp.minimum).toBe(1);

    expect(labelProp).toBeDefined();
    // Zod v4: transforms may not preserve type information in JSON Schema
    // The label field with .trim().optional().transform() loses type info
    // and only preserves the description

    // Execution should accept valid enum and numeric inputs and apply transform
    const executeResult = await coreTool.execute?.(
      { category: 'book', price: 25, label: '  BLUE ' },
      {
        abortSignal: new AbortController().signal,
        toolCallId: 'test-call-id',
        messages: [],
      },
    );

    expect(executeResult).not.toHaveProperty('error');
    expect(executeResult).toEqual({
      ok: true,
      received: { category: 'book', price: 25, label: 'blue' },
    });
  });

  describe('Zod v4 tool format hints', () => {
    const model = { provider: 'openai.responses', modelId: 'gpt-4.1', specificationVersion: 'v3' };
    const build = (inputSchema: z.ZodObject, strict?: boolean, toolSchemaCompat?: boolean) => {
      const tool = createTool({ id: 'save', description: 'Save', inputSchema, strict });
      return buildCoreTool(tool, 'save', model, toolSchemaCompat).parameters as {
        jsonSchema: { properties: Record<string, unknown> };
        validate: (value: unknown) => unknown;
      };
    };

    it.each([undefined, true])(
      'keeps format and local validation without generated patterns (strict: %s)',
      async strict => {
        const input = z.object({
          id: z.uuid(),
          start: z.iso.datetime().describe('Start.'),
          end: z.iso.datetime({ offset: true }),
          date: z.iso.date(),
          email: z.email(),
        });
        const before = z.toJSONSchema(input);
        const built = build(input, strict);
        expect(built.jsonSchema.properties).toEqual({
          id: { type: 'string', format: 'uuid' },
          start: { type: 'string', format: 'date-time', description: 'Start. UTC, ending in Z.' },
          end: { type: 'string', format: 'date-time' },
          date: { type: 'string', format: 'date' },
          email: { type: 'string', format: 'email', pattern: expect.any(String) },
        });
        expect(z.toJSONSchema(input)).toEqual(before);
        const valid = {
          id: '12345678-1234-4123-8123-123456789abc',
          start: '2026-05-01T12:00:00Z',
          end: '2026-05-01T12:00:00+02:00',
          date: '2026-05-01',
          email: 'me@example.com',
        };
        expect(await built.validate(valid)).toMatchObject({ success: true });
        for (const invalid of [{ id: 'x' }, { start: valid.end }, { date: '2026-02-29' }, { email: 'bad' }])
          expect(await built.validate({ ...valid, ...invalid })).toMatchObject({ success: false });
      },
    );

    it('keeps version and UTC hints through optional fields, arrays, unions and records', () => {
      const id = z.uuidv7();
      const input = z.object({
        ids: z.array(z.object({ id })),
        choice: z.union([z.uuidv4(), z.uuidv6()]),
        map: z.record(id, id),
        when: z.string().datetime().optional().describe('When?'),
      });
      const fields = build(input).jsonSchema.properties;
      expect(fields.ids).toMatchObject({ items: { properties: { id: { description: 'UUID v7.' } } } });
      expect(fields.choice).toMatchObject({ anyOf: [{ description: 'UUID v4.' }, { description: 'UUID v6.' }] });
      expect(fields.map).toMatchObject({
        propertyNames: { pattern: expect.any(String) },
        additionalProperties: { description: 'UUID v7.' },
      });
      expect(fields.when).toEqual({ type: 'string', format: 'date-time', description: 'When? UTC, ending in Z.' });
    });

    it.each([
      [false, true],
      [undefined, false],
    ])('keeps patterns for opt-outs (strict: %s, compat: %s)', (strict, compat) => {
      const input = z.object({ id: z.uuidv7().describe('Record.'), when: z.iso.datetime() });
      const original = z.toJSONSchema(input, { target: 'draft-7', io: 'input' }).properties;
      const first = build(input);
      expect(first.jsonSchema.properties.id).toEqual({
        type: 'string',
        format: 'uuid',
        description: 'Record. UUID v7.',
      });
      expect(build(input, strict, compat).jsonSchema.properties).toEqual(original);
      expect(build(input).jsonSchema).toEqual(first.jsonSchema);
    });

    it('describes the input side of wrapped fields and pipes', () => {
      const input = z.object({
        transformed: z.iso.datetime().transform(value => new Date(value)),
        readonly: z.iso.date().readonly(),
        piped: z.uuidv7().pipe(z.uuidv4()),
        caught: z.uuid().catch('fallback'),
        prefault: z.uuid().prefault('fallback'),
        required: z.uuid().optional().nonoptional(),
      });
      const fields = build(input).jsonSchema.properties;
      expect(fields.transformed).toEqual({ type: 'string', format: 'date-time', description: 'UTC, ending in Z.' });
      expect(fields.piped).toEqual({ type: 'string', format: 'uuid', description: 'UUID v7.' });
      for (const name of ['readonly', 'caught', 'prefault', 'required']) {
        expect(fields[name]).toHaveProperty('format', name === 'readonly' ? 'date' : 'uuid');
        expect(fields[name]).not.toHaveProperty('pattern');
      }
    });

    it('still rejects a different UUID version and unsupported times', async () => {
      const built = build(z.object({ id: z.uuidv7(), when: z.iso.datetime({ precision: 3 }) }));
      expect(built.jsonSchema.properties.id).toEqual({ type: 'string', format: 'uuid', description: 'UUID v7.' });
      const valid = { id: '12345678-1234-7123-8123-123456789abc', when: '2026-05-01T12:00:00.000Z' };
      expect(await built.validate(valid)).toMatchObject({ success: true });
      for (const invalid of [
        { id: '12345678-1234-4123-8123-123456789abc' },
        { when: '2026-05-01T12:00:00Z' },
        { when: '2026-05-01T12:00:00.000' },
      ])
        expect(await built.validate({ ...valid, ...invalid })).toMatchObject({ success: false });
    });

    it('shortens only generated patterns with a remaining format', () => {
      const full = z.object({
        id: z.string().uuid(),
        custom: z.string().regex(/^abc/),
        combined: z.uuid().regex(/^abc/),
        local: z.iso.datetime({ local: true }),
        time: z.iso.time(),
        milliseconds: z.iso.datetime({ precision: 3 }),
        customDate: z.iso.date().regex(/^2026/),
        customUuid: z.string().regex(/^abc/).meta({ format: 'uuid' }),
        override: z.uuid().meta({ pattern: '^abc' }),
        explicit: z.uuid().meta({ pattern: z.regexes.uuid().source }),
        customFormat: z.stringFormat('uuid', z.regexes.uuid()),
      });
      const fields = build(full).jsonSchema.properties;
      const { id, ...others } = fields;
      expect(id).toEqual({ type: 'string', format: 'uuid' });
      expect(others).toEqual(z.toJSONSchema(full.omit({ id: true }), { target: 'draft-7', io: 'input' }).properties);
    });
  });

  describe('maps sent as key/value entries', () => {
    const responsesModel = {
      provider: 'openai.responses',
      modelId: 'gpt-5.4-mini',
      specificationVersion: 'v2' as const,
    } as const;
    const runLabel = async (strict: boolean | undefined, input: unknown) => {
      const execute = vi.fn(async (args: unknown) => args);
      const tool = createTool({
        id: 'label',
        description: 'Labels an item',
        inputSchema: z.object({ item: z.number(), tags: z.record(z.string(), z.string()) }),
        ...(strict === undefined ? {} : { strict }),
        execute,
      });
      const result = await buildCoreTool(tool, 'label', responsesModel).execute?.(input, {
        abortSignal: new AbortController().signal,
        toolCallId: 'label-1',
        messages: [],
      });
      return { execute, result };
    };
    const entries = { item: 7, tags: [{ key: 'color', value: 'red' }] };

    it('does not decode a map twice when AI SDK v4 passes validated arguments to execute', async () => {
      const execute = vi.fn(async (args: unknown) => args);
      const tool = createTool({
        id: 'label',
        description: 'Labels an item',
        inputSchema: z.object({ item: z.number(), tags: z.object({}).passthrough() }),
        execute,
      });
      const built = buildCoreTool(tool, 'label', {
        ...responsesModel,
        provider: 'openai.chat',
        specificationVersion: 'v1',
        supportsStructuredOutputs: true,
      });
      const parameters = built.parameters as { validate?: (input: unknown) => unknown };
      const parsed = await parameters.validate?.(structuredClone(entries));
      expect(parsed).toEqual({ success: true, value: { item: 7, tags: { color: 'red' } } });
      if (!parsed || typeof parsed !== 'object' || !('value' in parsed)) throw new Error('Missing parsed arguments');
      await built.execute?.(parsed.value, {
        abortSignal: new AbortController().signal,
        toolCallId: 'label-1',
        messages: [],
      });
      expect(execute).toHaveBeenCalledWith({ item: 7, tags: { color: 'red' } }, expect.any(Object));
    });

    it('decodes entries only for a tool built strict', async () => {
      const { execute } = await runLabel(true, entries);
      expect(execute).toHaveBeenCalledWith({ item: 7, tags: { color: 'red' } }, expect.any(Object));
    });

    it('still passes a map sent as written to execute', async () => {
      const { execute } = await runLabel(undefined, { item: 7, tags: { color: 'red' } });
      expect(execute).toHaveBeenCalledWith({ item: 7, tags: { color: 'red' } }, expect.any(Object));
    });

    it('rejects a key sent twice instead of keeping one value', async () => {
      const { execute, result } = await runLabel(true, {
        item: 7,
        tags: [
          { key: 'color', value: 'red' },
          { key: 'color', value: 'blue' },
        ],
      });
      expect(execute).not.toHaveBeenCalled();
      expect(JSON.stringify(result)).toContain('appears more than once');
    });

    // A strict request sends a tool whose whole input is a map as { entries: [...] }.
    const runRootMap = async (strict: boolean | undefined, schema: z.ZodTypeAny, input: unknown) => {
      const execute = vi.fn(async (args: unknown) => args);
      const tool = createTool({
        id: 'set_flags',
        description: 'Sets flags',
        inputSchema: schema,
        ...(strict === undefined ? {} : { strict }),
        execute,
      });
      const result = await buildCoreTool(tool, 'set_flags', responsesModel).execute?.(input, {
        abortSignal: new AbortController().signal,
        toolCallId: 'flags-1',
        messages: [],
      });
      return { execute, result };
    };
    // A strict: true tool reads its own { entries } wrapper. For a tool built without strict, the AI SDK v5 model
    // wrapper that applied the strict rewrite rebuilds the map from the call (see model.test.ts), so it arrives as a map.
    it.each([
      ['a tool that does not set strict', undefined, { color: 'red' }],
      ['a strict: false tool', false, { color: 'red' }],
      ['a strict: true tool', true, { entries: [{ key: 'color', value: 'red' }] }],
    ])('passes a root map to execute for %s', async (_, strict, input) => {
      const { execute, result } = await runRootMap(strict, z.record(z.string(), z.string()), input);
      expect(result).not.toHaveProperty('error');
      expect(execute).toHaveBeenCalledWith({ color: 'red' }, expect.any(Object));
    });

    it('keeps a real map key named entries when the map values can be lists', async () => {
      const schema = z.record(z.string(), z.array(z.object({ key: z.string(), value: z.string() })));
      const input = { entries: [{ key: 'a', value: 'b' }] };
      const { execute } = await runRootMap(undefined, schema, input);
      expect(execute).toHaveBeenCalledWith({ entries: [{ key: 'a', value: 'b' }] }, expect.any(Object));
    });

    it.each([undefined, false])('rejects entries without a request rewrite (strict: %s)', async strict => {
      const { execute, result } = await runLabel(strict, entries);
      expect(result).toHaveProperty('error', true);
      expect(execute).not.toHaveBeenCalled();
      const tool = createTool({
        id: 'label',
        description: 'Labels an item',
        inputSchema: z.object({ item: z.number(), tags: z.record(z.string(), z.string()) }),
        strict: false,
        execute: async () => ({}),
      });
      const sent = (buildCoreTool(tool, 'label', responsesModel).parameters as any).jsonSchema;
      expect(sent.properties.tags.type).toBe('object');
      expect(sent.properties.tags.additionalProperties).toEqual({ type: 'string' });
    });
  });

  describe('strict: false opts out of strict-mode schema rewriting', () => {
    const openaiModelConfig = {
      provider: 'openai',
      modelId: 'gpt-4o',
      specificationVersion: 'v4' as const,
      supportsStructuredOutputs: true,
    } as const;

    const buildFor = (strict?: boolean, model: Record<string, unknown> = openaiModelConfig) => {
      const tool = createTool({
        id: 'partial-update-tool',
        description: 'Accepts partial updates',
        inputSchema: z.object({
          name: z.string().optional(),
          city: z.string().optional(),
        }),
        ...(strict === undefined ? {} : { strict }),
        execute: async () => ({ ok: true }),
      });

      const coreTool = buildCoreTool(tool, 'partialUpdateTool', model);
      const jsonSchema = (coreTool.parameters as any).jsonSchema ?? coreTool.parameters;
      return { required: (jsonSchema.required as string[] | undefined) ?? [], strict: coreTool.strict };
    };

    it('keeps optional properties optional and sends strict: false when the tool does not ask for strict', () => {
      expect(buildFor(undefined)).toEqual({ required: [], strict: false });
    });

    it('keeps optional properties optional for OpenAI reasoning models', () => {
      expect(buildFor(undefined, { ...openaiModelConfig, modelId: 'o3' })).toEqual({ required: [], strict: false });
    });

    it('promotes optional properties to required when the tool sets strict: true', () => {
      const { required, strict } = buildFor(true);
      expect(required).toEqual(expect.arrayContaining(['name', 'city']));
      expect(strict).toBe(true);
    });

    const groq = { ...openaiModelConfig, provider: 'groq', modelId: 'openai/gpt-oss-120b' };
    it('reads Groq dates and optional nulls in nested oneOf branches', async () => {
      const schema = z.object({
        event: z.discriminatedUnion('kind', [
          z.object({ kind: z.literal('text'), text: z.string() }),
          z.object({ kind: z.literal('date'), when: z.date(), note: z.string().optional() }),
        ]),
      });
      const tool = createTool({
        id: 'event',
        description: 'event',
        inputSchema: schema,
        execute: async input => input,
      });
      const built = buildCoreTool(tool, 'event', groq);
      const when = '2026-01-01T00:00:00Z';
      expect(await (built.parameters as any).validate({ event: { kind: 'date', when, note: null } })).toMatchObject({
        success: true,
        value: { event: { kind: 'date', when: new Date(when) } },
      });
    });
    it('reads Groq dates in tuple positions', async () => {
      const tool = createTool({
        id: 'event',
        description: 'event',
        inputSchema: z.object({ dates: z.tuple([z.date()]) }),
        execute: async input => input,
      });
      const built = buildCoreTool(tool, 'event', groq);
      const when = '2026-01-01T00:00:00Z';
      expect(await (built.parameters as any).validate({ dates: [when] })).toMatchObject({
        success: true,
        value: { dates: [new Date(when)] },
      });
    });
    it('reads Groq overlapping intersections when strict is false', async () => {
      const inputSchema = {
        type: 'object',
        allOf: [
          { type: 'object', properties: { label: { type: 'string' } } },
          { type: 'object', properties: { label: { type: 'string', minLength: 1 } } },
        ],
      } as const;
      const built = buildCoreTool(
        { id: 'label', description: 'label', strict: false, inputSchema, execute: async input => input },
        'label',
        groq,
      );
      const options = { toolCallId: 'label', messages: [], abortSignal: new AbortController().signal };
      expect(await built.execute?.({ label: 'ok' }, options)).toEqual({ label: 'ok' });
      expect(await built.execute?.({ label: '' }, options)).toHaveProperty('error', true);
    });

    it('keeps Groq lookup options optional unless the tool requests strict generation', async () => {
      expect(buildFor(true, groq)).toEqual({ required: ['name', 'city'], strict: true });
      const execute = vi.fn(async (input: unknown) => input);
      const tool = createTool({
        id: 'lookup',
        description: 'Look up a page',
        inputSchema: z.object({ page: z.string(), limit: z.number().optional() }),
        execute,
      });
      const built = buildCoreTool(tool, 'lookup', groq);
      expect((built.parameters as any).jsonSchema.required).toEqual(['page']);
      expect(built.strict).toBe(false);
      await built.execute?.({ page: 'Refund Policy' }, { toolCallId: 'lookup', messages: [] });
      expect(execute.mock.calls[0]?.[0]).toEqual({ page: 'Refund Policy' });
    });

    it('keeps Groq root union alternatives optional and decodes dates and maps as written', async () => {
      const execute = vi.fn(async (input: unknown) => input);
      const tool = createTool({
        id: 'event',
        description: 'Identify an event',
        inputSchema: z.union([
          z.object({ when: z.date(), tags: z.record(z.string(), z.string()) }),
          z.object({ name: z.string() }),
        ]),
        execute,
      });
      const built = buildCoreTool(tool, 'event', groq);
      const schema = (built.parameters as any).jsonSchema;
      expect(schema.type).toBe('object');
      expect(schema.required ?? []).toEqual([]);
      expect(schema.properties.tags.type).toBe('object');
      const when = '2026-01-01T00:00:00Z';
      await built.execute?.({ when, tags: { color: 'red' } }, { toolCallId: 'event', messages: [] });
      expect(execute.mock.calls[0]?.[0]).toEqual({ when: new Date(when), tags: { color: 'red' } });
    });

    it('promotes optional properties to required on AI SDK v4 OpenAI models that send every tool strict', () => {
      const { required, strict } = buildFor(undefined, {
        ...openaiModelConfig,
        modelId: 'gpt-5.4-mini',
        specificationVersion: 'v1',
        supportsStructuredOutputs: true,
      });
      expect(required).toEqual(expect.arrayContaining(['name', 'city']));
      expect(strict).toBeUndefined();
    });

    it('keeps optional properties optional when the tool sets strict: false', () => {
      expect(buildFor(false)).toEqual({ required: [], strict: false });
    });

    it('removes the emoji pattern OpenAI rejects and keeps the format it accepts when the tool is not strict', () => {
      const tool = createTool({
        id: 'emoji-tool',
        description: 'Takes an emoji',
        inputSchema: z.object({ icon: z.string().emoji().optional() }),
        execute: async () => ({ ok: true }),
      });
      const coreTool = buildCoreTool(tool, 'emojiTool', openaiModelConfig);
      const icon = ((coreTool.parameters as any).jsonSchema ?? coreTool.parameters).properties.icon;
      // gpt-4.1-mini rejects the \p{...} regex syntax with or without strict mode; only strict mode checks formats.
      expect(icon).not.toHaveProperty('pattern');
      expect(icon.format).toBe('emoji');
    });
  });
});
