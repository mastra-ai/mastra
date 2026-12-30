import Ajv from 'ajv';
import { describe, it, expect } from 'vitest';
import { z } from 'zod';
import { applyOpenAICompatTransforms } from '../standard-schema-compat';
import type { ModelInformation } from '../types';
import { isZodType } from '../utils';
import { zodToJsonSchema } from '../zod-to-json';
import { OpenAISchemaCompatLayer } from './openai';
import { OpenAIReasoningSchemaCompatLayer } from './openai-reasoning';
import { createSuite, createOpenAISuite } from './test-suite';

/** Check if all properties are in the required array (OpenAI strict mode requirement) */
function allPropsRequired(jsonSchema: any): { valid: boolean; missing: string[] } {
  if (!jsonSchema.properties) return { valid: true, missing: [] };
  const propKeys = Object.keys(jsonSchema.properties);
  const required = jsonSchema.required || [];
  const missing = propKeys.filter(k => !required.includes(k));
  return { valid: missing.length === 0, missing };
}

describe('OpenAISchemaCompatLayer', () => {
  const modelInfo: ModelInformation = {
    provider: 'openai',
    modelId: 'gpt-4o',
    supportsStructuredOutputs: false,
  };

  const compat = new OpenAISchemaCompatLayer(modelInfo);
  createSuite(compat);
  createOpenAISuite(compat);

  // Optional properties from external JSON Schema / MCP tools must not have their
  // nested subtrees copied across the containing property and anyOf branches, which
  // caused exponential schema growth with nesting depth.
  describe('optional properties from external JSON Schema', () => {
    it('adds a null alternative to an optional typeless anyOf property (#26703)', () => {
      const result = compat.processToJSONSchema({
        type: 'object',
        properties: {
          value: { anyOf: [{ type: 'string' }, { type: 'number' }] },
          already: { anyOf: [{ type: 'string' }, { type: 'null' }] },
          needed: { anyOf: [{ type: 'string' }, { type: 'number' }] },
        },
        required: ['needed'],
        additionalProperties: false,
      } as any) as Record<string, any>;

      expect(result.required).toEqual(expect.arrayContaining(['value', 'already', 'needed']));
      expect(result.properties.value.anyOf).toEqual([{ type: 'string' }, { type: 'number' }, { type: 'null' }]);
      expect(result.properties.already.anyOf).toEqual([{ type: 'string' }, { type: 'null' }]);
      // A required union stays non-nullable.
      expect(result.properties.needed.anyOf).toEqual([{ type: 'string' }, { type: 'number' }]);
    });

    it('lets an optional typeless anyOf with sibling enum/const accept null (#26703)', () => {
      const result = compat.processToJSONSchema({
        type: 'object',
        properties: {
          code: { anyOf: [{ type: 'string' }, { type: 'number' }], enum: ['a', 1] },
          fixed: { anyOf: [{ type: 'string' }, { type: 'number' }], const: 'a' },
        },
        additionalProperties: false,
      } as any) as Record<string, any>;

      const validate = new Ajv({ strict: false }).compile(result);
      expect(validate({ code: null, fixed: null })).toBe(true);
      expect(validate({ code: 'a', fixed: 'a' })).toBe(true);
      // Non-null values keep their constraints.
      expect(validate({ code: 'b', fixed: null })).toBe(false);
      expect(validate({ code: null, fixed: 1 })).toBe(false);
    });

    const searchToolSchema = {
      type: 'object',
      properties: {
        query: { type: 'string' },
        filter: {
          type: ['string', 'object'],
          description: 'Filter object or saved filter name',
          properties: {
            field: { type: 'string' },
            note: { type: 'string' },
          },
          required: ['field'],
          additionalProperties: false,
        },
      },
      required: ['query'],
    };

    it('adds null to a multi-type optional property and keeps its keywords in place', () => {
      const result = compat.processToJSONSchema(structuredClone(searchToolSchema) as any) as Record<string, any>;

      expect(result.properties.filter).toEqual({
        type: ['string', 'object', 'null'],
        description: 'Filter object or saved filter name',
        properties: { field: { type: 'string' }, note: { type: ['string', 'null'] } },
        required: ['field', 'note'],
        additionalProperties: false,
      });
      expect(result.required).toEqual(['query', 'filter']);
      expect(JSON.stringify(result)).not.toContain('x-optional');
    });

    it('adds null to the enum of an optional enum or const property', () => {
      const result = compat.processToJSONSchema({
        type: 'object',
        properties: {
          mode: { type: ['string', 'integer'], enum: ['fast', 'slow', 1, 2] },
          encoding: { type: 'string', enum: ['utf8', 'base64'] },
          kind: { type: 'string', const: 'input' },
          requiredKind: { type: 'string', const: 'input' },
        },
        required: ['requiredKind'],
      } as any) as Record<string, any>;

      expect(result.properties.mode).toEqual({
        type: ['string', 'integer', 'null'],
        enum: ['fast', 'slow', 1, 2, null],
      });
      expect(result.properties.encoding).toEqual({ type: ['string', 'null'], enum: ['utf8', 'base64', null] });
      expect(result.properties.kind).toEqual({ type: ['string', 'null'], enum: ['input', null] });
      expect(result.properties.requiredKind).toEqual({ type: 'string', const: 'input' });

      const validate = new Ajv({ strict: false }).compile(result);
      expect(validate({ mode: null, encoding: null, kind: null, requiredKind: 'input' })).toBe(true);
      expect(validate({ mode: 'other', encoding: null, kind: null, requiredKind: 'input' })).toBe(false);
    });

    it('grows linearly with nesting depth for multi-type optional properties', () => {
      function nested(depth: number): Record<string, any> {
        if (depth === 0) {
          return {
            type: 'object',
            properties: { sentinel: { type: 'string', description: 'SENTINEL_MARKER' } },
            required: ['sentinel'],
            additionalProperties: false,
          };
        }
        return {
          type: 'object',
          properties: {
            filter: {
              type: ['object', 'string'],
              properties: { child: nested(depth - 1) },
              required: ['child'],
              additionalProperties: false,
            },
          },
          required: [],
          additionalProperties: false,
        };
      }

      // Each level adds two objects; depth 4 is 9 levels, inside OpenAI's limit of 10.
      const sizes = [1, 2, 4].map(depth => {
        const json = JSON.stringify(compat.processToJSONSchema(nested(depth) as any));
        expect(json.split('SENTINEL_MARKER').length - 1).toBe(1);
        return json.length;
      });
      const perLevel = sizes[1]! - sizes[0]!;
      expect(sizes[2]!).toBe(sizes[1]! + 2 * perLevel);
    });

    it('still accepts an object, a string, and null through the compat validation path', async () => {
      const compatSchema = compat.processToCompatSchema(structuredClone(searchToolSchema) as any);

      const objectResult = await compatSchema['~standard'].validate({ query: 'a', filter: { field: 'name' } });
      expect(objectResult).not.toHaveProperty('issues');

      const stringResult = await compatSchema['~standard'].validate({ query: 'a', filter: 'saved-filter' });
      expect(stringResult).not.toHaveProperty('issues');

      // null was promoted by the compat layer, so it converts back to undefined
      const nullResult: any = await compatSchema['~standard'].validate({ query: 'a', filter: null });
      expect(nullResult).not.toHaveProperty('issues');
      expect(nullResult.value.filter).toBeUndefined();
    });

    it('converts branch-local nested optional nulls back to undefined', async () => {
      const compatSchema = compat.processToCompatSchema(structuredClone(searchToolSchema) as any);

      // `note` is optional inside the object branch; strict mode makes the model emit null
      const result: any = await compatSchema['~standard'].validate({
        query: 'a',
        filter: { field: 'name', note: null },
      });
      expect(result).not.toHaveProperty('issues');
      expect(result.value.filter.note).toBeUndefined();
    });

    it('preserves parent date metadata when traversing a multi-type property', async () => {
      const dateSchema = {
        '~standard': {
          version: 1,
          vendor: 'test',
          validate: (value: any) =>
            value.timestamp instanceof Date
              ? { value }
              : { issues: [{ message: 'timestamp must be a Date', path: ['timestamp'] }] },
          jsonSchema: {
            input: () => ({
              type: 'object',
              properties: {
                timestamp: {
                  type: ['string', 'number'],
                  format: 'date-time',
                  'x-date': true,
                },
              },
              required: [],
            }),
            output: () => ({}),
          },
        },
      } as any;
      const compatSchema = compat.processToCompatSchema(dateSchema);

      const result: any = await compatSchema['~standard'].validate({ timestamp: '2026-08-12T12:00:00.000Z' });
      expect(result).not.toHaveProperty('issues');
      expect(result.value.timestamp).toEqual(new Date('2026-08-12T12:00:00.000Z'));
    });
  });

  // OpenAI strict mode rejects `propertyNames`, which z.record() emits for its key type.
  // See https://github.com/mastra-ai/mastra/issues/19273
  describe('z.record() under strict mode', () => {
    it('drops propertyNames from a top-level record', () => {
      const json = compat.processToJSONSchema(z.record(z.string(), z.string()));

      expect(json).not.toHaveProperty('propertyNames');
    });

    it('drops propertyNames from a nested record', () => {
      const json = compat.processToJSONSchema(z.object({ flags: z.record(z.string(), z.string()) }));

      expect(json.properties!['flags']).not.toHaveProperty('propertyNames');
    });
  });

  describe('shouldApply', () => {
    it('should apply for OpenAI models without structured outputs', () => {
      const modelInfo: ModelInformation = {
        provider: 'openai',
        modelId: 'gpt-4o',
        supportsStructuredOutputs: false,
      };

      const layer = new OpenAISchemaCompatLayer(modelInfo);
      expect(layer.shouldApply()).toBe(true);
    });

    it('should apply for OpenAI models with structured outputs', () => {
      const modelInfo: ModelInformation = {
        provider: 'openai',
        modelId: 'gpt-4o',
        supportsStructuredOutputs: true,
      };

      const layer = new OpenAISchemaCompatLayer(modelInfo);
      expect(layer.shouldApply()).toBe(true);
    });

    it('should not apply for non-OpenAI models', () => {
      const modelInfo: ModelInformation = {
        provider: 'anthropic',
        modelId: 'claude-3-5-sonnet',
        supportsStructuredOutputs: false,
      };

      const layer = new OpenAISchemaCompatLayer(modelInfo);
      expect(layer.shouldApply()).toBe(false);
    });

    it.each([
      ['azure.responses', 'my-gpt5-deployment'],
      ['azure.chat', 'gpt-4o'],
      ['azure.chat', 'demo1-gpt'],
      ['azure.chat', 'sales-gpt5-prod'],
      ['azure.chat', 'chatgpt-4o-latest'],
      ['azure.chat', 'graphic-gpt'],
      ['azure.chat', 'sophia-gpt-4o'],
      ['azure.responses', 'gpt-4o-telemetry'],
      ['azure.chat', 'metadata-gpt'],
      ['azure.chat', 'grokking-gpt-4o'],
      ['azure.completion', 'gpt-35-turbo-instruct'],
    ])('should apply for @ai-sdk/azure models (%s, %s)', (provider, modelId) => {
      const layer = new OpenAISchemaCompatLayer({ provider, modelId, supportsStructuredOutputs: false });
      expect(layer.shouldApply()).toBe(true);
    });

    it.each([
      ['azure.responses', 'production'],
      ['azure.chat', 'my-deployment'],
      ['azure.chat', 'proto3-chat'],
      ['azure.responses', 'solo4'],
      ['azure.chat', 'gptzero-clone'],
      ['azure.responses', 'claude-sonnet-4-5'],
      ['azure.responses', 'deepseek-v3'],
      ['azure.chat', 'meta-llama-3-70b'],
      ['azure.responses', 'o3-mini'],
      ['azure.chat', 'DeepSeek-V3'],
      ['azure.chat', 'Meta-Llama-3.1-405B-Instruct'],
      ['azure.chat', 'Llama-3.3-70B-Instruct'],
      ['azure.chat', 'Mistral-Large-2411'],
      ['azure.chat', 'Phi-4'],
      ['azure.chat', 'grok-3'],
      ['azure.chat', 'Cohere-command-r-plus'],
      ['azure.responses', 'prod-claude-sonnet'],
      ['azure.chat', 'llama3-70b'],
      ['azure.chat', 'phi4-prod'],
      ['azure.chat', 'Codestral-2501'],
      ['azure.chat', 'Ministral-3B'],
      ['azure.chat', 'Mixtral-8x7B-Instruct'],
      ['azure.chat', 'CodeLlama-34b-Instruct-hf'],
      ['azure.deepseek', 'prod-r1'],
      ['azure.deepseek', 'my-gpt-like-deployment'],
    ])(
      'should not apply for @ai-sdk/azure deployments not clearly named for an OpenAI model (%s, %s)',
      (provider, modelId) => {
        const layer = new OpenAISchemaCompatLayer({ provider, modelId, supportsStructuredOutputs: false });
        expect(layer.shouldApply()).toBe(false);
      },
    );
  });

  describe('@ai-sdk/azure models', () => {
    const azureCompat = new OpenAISchemaCompatLayer({
      provider: 'azure.responses',
      modelId: 'my-gpt5-deployment',
      supportsStructuredOutputs: false,
    });
    const schema = z.object({
      query: z.string(),
      outcome: z.enum(['WON', 'LOST', 'OPEN']).optional(),
      maxDealAmount: z.number().optional(),
    });

    it('offers optional properties as required and nullable', () => {
      const json = azureCompat.processToJSONSchema(schema) as Record<string, any>;
      expect(allPropsRequired(json)).toEqual({ valid: true, missing: [] });
      const validate = new Ajv({ strict: false }).compile(json);
      expect(validate({ query: 'Acme', outcome: null, maxDealAmount: null })).toBe(true);
    });

    it('maps null back to undefined before the tool runs', async () => {
      const compatSchema = azureCompat.processToCompatSchema(schema);
      const result: any = await compatSchema['~standard'].validate({
        query: 'Acme',
        outcome: null,
        maxDealAmount: null,
      });
      expect(result).not.toHaveProperty('issues');
      expect(result.value.outcome).toBeUndefined();
      expect(result.value.maxDealAmount).toBeUndefined();
    });

    it.each([
      ['is transformed by applyOpenAICompatTransforms', 'azure.chat', 'gpt-4o'],
      [
        'is transformed by applyOpenAICompatTransforms for prefixed reasoning deployments',
        'azure.responses',
        'my-o3-deployment',
      ],
    ] as const)('%s', (_title, provider, modelId) => {
      const processed = applyOpenAICompatTransforms(schema, {
        provider,
        modelId,
        supportsStructuredOutputs: false,
      });
      expect(processed).not.toBe(schema);
    });
  });

  // =============================================================================
  // Agent network structured output flow simulation
  //
  // When modelId is falsy (e.g., agent networks), the compat layer must still run.
  // execute.ts enables strictJsonSchema independently, so unprocessed schemas get rejected.
  // =============================================================================

  describe('agent network defaultCompletionSchema with falsy modelId', () => {
    // Exact schema from packages/core/src/loop/network/validation.ts:370-377
    const defaultCompletionSchemaNetwork = z.object({
      isComplete: z.boolean().describe('Whether the task is complete'),
      completionReason: z.string().describe('Explanation of why the task is or is not complete'),
      finalResult: z
        .string()
        .optional()
        .describe('The final result text to return to the user. omit if primitive result is sufficient'),
    });

    /**
     * Simulates the agent.ts structured output flow:
     *   1. Check if provider/modelId includes 'openai'
     *   2. Check isZodType(schema)
     *   3. Construct compat layer, call processToCompatSchema()
     *   4. Extract JSON schema from the compat schema
     *   5. strict mode enabled if provider.startsWith('openai')
     */
    function simulateAgentStructuredOutputFlow(schema: any, targetProvider: string, targetModelId: string | undefined) {
      let jsonSchema: Record<string, unknown>;

      // Optional chaining on targetModelId
      if (targetProvider.includes('openai') || targetModelId?.includes('openai')) {
        // Compat runs even with falsy modelId (no targetModelId guard)
        if (isZodType(schema)) {
          const modelInfo = {
            provider: targetProvider,
            modelId: targetModelId ?? '',
            supportsStructuredOutputs: false,
          };
          const isReasoningModel = /^o[1-5]/.test(targetModelId ?? '');
          const compat = isReasoningModel
            ? new OpenAIReasoningSchemaCompatLayer(modelInfo)
            : new OpenAISchemaCompatLayer(modelInfo);
          if (compat.shouldApply()) {
            const processed = compat.processToCompatSchema(schema);
            jsonSchema = processed['~standard'].jsonSchema.input({ target: 'draft-07' });
          } else {
            jsonSchema = zodToJsonSchema(schema) as Record<string, unknown>;
          }
        } else {
          jsonSchema = zodToJsonSchema(schema) as Record<string, unknown>;
        }
      } else {
        jsonSchema = zodToJsonSchema(schema) as Record<string, unknown>;
      }

      // Strict mode check is independent of compat layer
      const strictModeEnabled = targetProvider.startsWith('openai');

      return { jsonSchema, strictModeEnabled };
    }

    it('happy path: valid modelId → compat layer runs → schema is strict-mode compliant', () => {
      const { jsonSchema, strictModeEnabled } = simulateAgentStructuredOutputFlow(
        defaultCompletionSchemaNetwork,
        'openai.responses',
        'gpt-4o',
      );
      expect(strictModeEnabled).toBe(true);
      expect(allPropsRequired(jsonSchema).valid).toBe(true);
    });

    it('undefined modelId → compat layer still runs → schema is strict-mode compliant', () => {
      // Agent network with OpenAI, modelId is falsy.
      const { jsonSchema, strictModeEnabled } = simulateAgentStructuredOutputFlow(
        defaultCompletionSchemaNetwork,
        'openai.responses',
        undefined,
      );

      expect(strictModeEnabled).toBe(true);
      expect(allPropsRequired(jsonSchema).valid).toBe(true);
    });

    it('empty string modelId → compat layer still runs → schema is strict-mode compliant', () => {
      const { jsonSchema, strictModeEnabled } = simulateAgentStructuredOutputFlow(
        defaultCompletionSchemaNetwork,
        'openai.responses',
        '',
      );

      expect(strictModeEnabled).toBe(true);
      expect(allPropsRequired(jsonSchema).valid).toBe(true);
    });
  });
});

describe('OpenAISchemaCompatLayer without strict mode', () => {
  const modelInfo: ModelInformation = {
    provider: 'openai',
    modelId: 'gpt-4o-mini',
    supportsStructuredOutputs: false,
  };

  it.each([
    ['chat', new OpenAISchemaCompatLayer(modelInfo, { strict: false })],
    ['reasoning', new OpenAIReasoningSchemaCompatLayer({ ...modelInfo, modelId: 'o3' }, { strict: false })],
  ])('keeps optional fields out of required for %s models', (_name, compat) => {
    const result = compat.processToAISDKSchema(
      z.object({ query: z.string(), limit: z.number().optional(), page: z.number().default(1) }),
    ).jsonSchema as Record<string, any>;

    expect(result.required).toEqual(['query']);
    expect(result).not.toHaveProperty('x-optional');
    expect(result.properties.limit).toEqual({ type: 'number' });
  });

  it.each([
    ['chat', new OpenAISchemaCompatLayer(modelInfo, { strict: false })],
    ['reasoning', new OpenAIReasoningSchemaCompatLayer({ ...modelInfo, modelId: 'o3' }, { strict: false })],
  ])('keeps fields with a default out of required for %s models, nested too', (_name, compat) => {
    const schema = compat.processToAISDKSchema(
      z.object({
        q: z.string(),
        d: z.number().default(1),
        nested: z.object({ x: z.string(), y: z.number().default(2) }).optional(),
      }),
    );
    const result = schema.jsonSchema as Record<string, any>;
    const nested = result.properties.nested.anyOf?.find((s: any) => s.type === 'object') ?? result.properties.nested;

    expect(result.required).toEqual(['q']);
    expect(nested.required).toEqual(['x']);
    expect(schema.validate!({ q: 'a', nested: { x: 'b' } })).toEqual({
      success: true,
      value: { q: 'a', d: 1, nested: { x: 'b', y: 2 } },
    });
  });

  it('keeps a required field with a default in an external JSON Schema required', () => {
    const compat = new OpenAISchemaCompatLayer(modelInfo, { strict: false });
    const input = {
      type: 'object',
      properties: { query: { type: 'string' }, limit: { type: 'number', default: 10 } },
      required: ['query', 'limit'],
    } as any;
    const sent = compat.processToJSONSchema(input) as Record<string, any>;
    const validate = compat.processToCompatSchema(input)['~standard'].validate;

    expect(sent.required).toEqual(['query', 'limit']);
    expect(validate({ query: 'refunds' })).toMatchObject({ issues: expect.any(Array) });
    expect(validate({ query: 'refunds', limit: 5 })).toEqual({ value: { query: 'refunds', limit: 5 } });
  });

  it('keeps optional fields out of required for an external JSON Schema', () => {
    const compat = new OpenAISchemaCompatLayer(modelInfo, { strict: false });
    const result = compat.processToJSONSchema({
      type: 'object',
      properties: { query: { type: 'string' }, filters: { type: 'object', additionalProperties: { type: 'string' } } },
      required: ['query'],
    } as any) as Record<string, any>;

    expect(result.required).toEqual(['query']);
    expect(result.properties.filters.additionalProperties).toEqual({ type: 'string' });
  });

  it('keeps string formats and patterns as written, since OpenAI only checks them in strict mode', () => {
    const schema = z.object({
      email: z.string().email(),
      icon: z.string().emoji(),
      code: z.string().regex(/^[a-z]+$/),
    });
    const result = new OpenAISchemaCompatLayer(
      { provider: 'openai', modelId: 'gpt-4.1-mini', supportsStructuredOutputs: false },
      { strict: false },
    ).processToJSONSchema(schema) as any;

    expect(result.properties.email.format).toBe('email');
    expect(result.properties.icon.format).toBe('emoji');
    expect(result.properties.code.pattern).toBe('^[a-z]+$');
  });

  it('accepts a call that leaves optional fields out', () => {
    const compat = new OpenAISchemaCompatLayer(modelInfo, { strict: false });
    const schema = compat.processToAISDKSchema(z.object({ query: z.string(), limit: z.number().optional() }));

    expect(schema.validate!({ query: 'refunds' })).toEqual({ success: true, value: { query: 'refunds' } });
  });

  it('accepts null for an optional field and keeps null for a nullable one', () => {
    const compat = new OpenAISchemaCompatLayer(modelInfo, { strict: false });
    const schema = compat.processToAISDKSchema(
      z.object({ query: z.string(), limit: z.number().optional(), cursor: z.string().nullable() }),
    );

    expect(schema.validate!({ query: 'refunds', limit: null, cursor: null })).toEqual({
      success: true,
      value: { query: 'refunds', limit: undefined, cursor: null },
    });
  });
});
