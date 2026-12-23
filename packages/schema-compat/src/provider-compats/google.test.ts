import type { JSONSchema7 } from 'json-schema';
import { describe, it, expect } from 'vitest';
import { z } from 'zod';
import { standardSchemaToJSONSchema, toStandardSchema } from '../standard-schema/standard-schema';
import type { ModelInformation } from '../types';
import { applyCompatLayer } from '../utils';
import { AnthropicSchemaCompatLayer } from './anthropic';
import { GoogleSchemaCompatLayer } from './google';
import { createSuite } from './test-suite';

describe('GoogleSchemaCompatLayer', () => {
  const modelInfo: ModelInformation = {
    provider: 'google',
    modelId: 'gemini-pro',
    supportsStructuredOutputs: false,
  };

  const layer = new GoogleSchemaCompatLayer(modelInfo);
  createSuite(layer);

  describe('shouldApply', () => {
    it.each([
      ['should apply when provider includes google', 'google', 'gemini-pro', true],
      ['should apply when modelId includes google', 'vertex-ai', 'google/gemini-1.5-pro', true],
      ['should apply for gemini models via google provider', 'google', 'gemini-1.5-flash', true],
      ['should apply for gemini models via random provider', 'random', 'gemini-1.5-flash', true],
      [
        'should apply for Gemini models served through Google Vertex',
        'googleVertex.generative-ai',
        'gemini-2.5-pro',
        true,
      ],
      [
        'should not apply for Claude models served through Google Vertex',
        'googleVertex.anthropic.messages',
        'claude-sonnet-4-5',
        false,
      ],
      ['should not apply for non-Google models', 'openai', 'gpt-4o', false],
    ] as const)('%s', (_title, provider, modelId, expected) => {
      const modelInfo: ModelInformation = {
        provider,
        modelId,
        supportsStructuredOutputs: false,
      };

      const layer = new GoogleSchemaCompatLayer(modelInfo);
      expect(layer.shouldApply()).toBe(expected);
    });
  });

  describe('getSchemaTarget', () => {
    it('should return jsonSchema7', () => {
      const modelInfo: ModelInformation = {
        provider: 'google',
        modelId: 'gemini-pro',
        supportsStructuredOutputs: false,
      };

      const layer = new GoogleSchemaCompatLayer(modelInfo);
      expect(layer.getSchemaTarget()).toBe('jsonSchema7');
    });
  });

  describe('compatibility layer selection', () => {
    it('uses Anthropic compatibility for Claude models served through Google Vertex', () => {
      const modelInfo: ModelInformation = {
        provider: 'googleVertex.anthropic.messages',
        modelId: 'claude-sonnet-4-5',
        supportsStructuredOutputs: false,
      };
      const googleLayer = new GoogleSchemaCompatLayer(modelInfo);
      const anthropicLayer = new AnthropicSchemaCompatLayer(modelInfo);

      expect(googleLayer.shouldApply()).toBe(false);
      expect(anthropicLayer.shouldApply()).toBe(true);

      const schema = applyCompatLayer({
        schema: {
          type: 'object',
          properties: {
            nullableString: {
              type: ['string', 'null'],
            },
          },
        },
        compatLayers: [googleLayer, anthropicLayer],
        mode: 'jsonSchema',
      });

      expect(schema).toMatchObject({
        type: 'object',
        properties: {
          nullableString: {
            type: ['string', 'null'],
          },
        },
      });
      expect((schema as any).properties.nullableString.nullable).toBeUndefined();
    });
  });

  describe('processToAISDKSchema', () => {
    it('keeps JSON Schema type arrays, which Gemini and the AI SDK conversion accept', () => {
      const input = {
        type: 'object',
        properties: {
          nullableString: { type: ['string', 'null'], description: 'A nullable string' },
          jsonValue: {
            type: ['string', 'number', 'integer', 'boolean', 'object', 'null'],
            description: 'A JSON value',
          },
        },
      } as JSONSchema7;
      const result = applyCompatLayer({ schema: input, compatLayers: [layer], mode: 'jsonSchema' });
      const converted = standardSchemaToJSONSchema(toStandardSchema(input as any), { target: 'draft-07', io: 'input' });

      expect(result).toEqual(converted);
    });

    it('describes a boolean literal in a union instead of sending it as an enum', () => {
      const schema = layer.processToAISDKSchema(z.object({ value: z.union([z.literal(false), z.literal('auto')]) }));

      expect((schema.jsonSchema as any).properties.value.anyOf).toEqual([
        { type: 'boolean', description: 'Must be false.' },
        { type: 'string', const: 'auto', enum: ['auto'] },
      ]);
    });

    it('does not crash on zod v4 record schemas with the buggy zod <= 4.3.6 def shape (#17051)', () => {
      const schema = z.object({ flags: z.record(z.string(), z.boolean()) });
      // Zod v4 < 4.4.0 stores single-arg z.record(valueSchema) in def.keyType
      // and leaves def.valueType undefined, crashing toJSONSchema. Recreate
      // that def shape so the regression is testable on any zod version.
      const def = (schema.shape.flags as any)._zod.def;
      def.keyType = def.valueType;
      def.valueType = undefined;

      const result = applyCompatLayer({
        schema,
        compatLayers: [layer],
        mode: 'aiSdkSchema',
      });

      expect((result.jsonSchema as any).properties.flags.type).toBe('object');
    });
  });

  describe('processToJSONSchema — OpenAPI 3.0 compat (issue #17057)', () => {
    it('sends a typeless z.any() property as written (#17325)', () => {
      // #17325 was a 400 through OpenRouter for this agent-as-tool schema. Every sender now accepts the typeless
      // property as written (AI SDK Google v6 and v7, and OpenRouter on gemini-3.1-flash-lite and gemini-3.5-flash).
      const schema = z.object({
        prompt: z.string().describe('Prompt for the sub-agent'),
        threadId: z.string().nullish().describe('Thread ID'),
        suspendedToolRunId: z.string().nullable().optional().describe('Suspended run ID'),
        resumeData: z.any().optional().describe('Resume data'),
      });

      const result = layer.processToJSONSchema(schema) as Record<string, any>;

      expect(result.required).toEqual(['prompt']);
      expect(result.properties.resumeData).toEqual({ description: 'Resume data' });
    });

    it('rewrites oneOf to anyOf for discriminated unions', () => {
      const schema = z.object({
        event: z.discriminatedUnion('kind', [
          z.object({ kind: z.literal('click'), x: z.number() }),
          z.object({ kind: z.literal('hover'), seconds: z.number() }),
        ]),
      });

      const result = layer.processToJSONSchema(schema) as Record<string, any>;
      const json = JSON.stringify(result);

      // Must not contain oneOf
      expect(json).not.toContain('"oneOf"');
      // Must contain anyOf for the union
      expect(result.properties.event).toHaveProperty('anyOf');
      expect(result.properties.event.anyOf).toHaveLength(2);
    });

    it('adds a matching enum to a string const', () => {
      const result = layer.processToJSONSchema(z.object({ mode: z.literal('strict') })) as Record<string, any>;

      expect(result.properties.mode).toEqual({ type: 'string', const: 'strict', enum: ['strict'] });
    });

    it('keeps a nullable type as written', () => {
      const result = layer.processToJSONSchema(z.object({ name: z.string().nullable() })) as Record<string, any>;

      expect(result.properties.name).toEqual({ type: ['string', 'null'] });
    });

    it('converts tuple items from array form to single anyOf schema', () => {
      const schema = z.object({ coords: z.tuple([z.number(), z.string()]) });

      const result = layer.processToJSONSchema(schema) as Record<string, any>;

      // items should be a single schema with anyOf, not an array
      expect(Array.isArray(result.properties.coords.items)).toBe(false);
      expect(result.properties.coords.items).toHaveProperty('anyOf');
    });

    it('keeps $schema and additionalProperties, which Gemini accepts', () => {
      const result = layer.processToJSONSchema(z.object({ name: z.string() })) as Record<string, any>;

      expect(result.$schema).toBe('http://json-schema.org/draft-07/schema#');
      expect(result.additionalProperties).toBe(false);
    });

    const refTarget = (schema: Record<string, any>, ref: string) => {
      expect(ref).toMatch(/^#\/(definitions|\$defs)\/[^/]+$/);
      const [, group, name] = ref.split('/');
      return schema[group!][name!];
    };

    it('keeps a recursive schema as a $ref to a root-level definition', () => {
      const Node: z.ZodType<{ name: string; children?: unknown[] }> = z.object({
        name: z.string(),
        get children() {
          return z.array(Node).optional();
        },
      });
      for (const result of [
        layer.processToJSONSchema(z.object({ tree: Node })) as Record<string, any>,
        layer.processToAISDKSchema(z.object({ tree: Node })).jsonSchema as Record<string, any>,
      ]) {
        const node = refTarget(result, result.properties.tree.$ref);
        expect(node.properties.name.type).toBe('string');
        expect(refTarget(result, node.properties.children.items.$ref)).toBe(node);
      }
    });

    it('points a root self-reference at a root-level definition', () => {
      const Category: z.ZodType<{ name: string; children: unknown[] }> = z.object({
        name: z.string(),
        children: z.lazy(() => z.array(Category)),
      });
      for (const result of [
        layer.processToJSONSchema(Category) as Record<string, any>,
        layer.processToAISDKSchema(Category).jsonSchema as Record<string, any>,
      ]) {
        expect(JSON.stringify(result)).not.toContain('"$ref":"#"');
        expect(result.type).toBe('object');
        expect(result.properties.name.type).toBe('string');
        const node = refTarget(result, result.properties.children.items.$ref);
        expect(node.properties.name.type).toBe('string');
        expect(refTarget(result, node.properties.children.items.$ref)).toBe(node);
      }
    });

    it('reads dates at every depth of a recursive schema', async () => {
      const Node: z.ZodType<{ at: Date; children?: unknown[] }> = z.object({
        at: z.date(),
        get children() {
          return z.array(Node).optional();
        },
      });
      const compat = layer.processToCompatSchema(z.object({ tree: Node }));
      const at = '2026-01-02T03:04:05.000Z';
      const result = await compat['~standard'].validate({ tree: { at, children: [{ at, children: [{ at }] }] } });
      const when = new Date(at);
      expect(result).toEqual({ value: { tree: { at: when, children: [{ at: when, children: [{ at: when }] }] } } });
    });

    it('keeps a record as an object with additionalProperties', () => {
      const result = layer.processToJSONSchema(z.object({ tags: z.record(z.string(), z.string()) })) as Record<
        string,
        any
      >;

      expect(result.properties.tags.type).toBe('object');
      expect(result.properties.tags.additionalProperties).toEqual({ type: 'string' });
    });

    it('sends type arrays from external JSON Schema as written', () => {
      // External tools (MCP, raw JSON Schema) often use type arrays. Gemini accepts them and the AI SDK conversion
      // turns them into its own nullable form, so they are not changed.
      const properties = {
        value: { type: ['string', 'null'] },
        either: { type: ['string', 'number', 'null'] },
        resumeData: { description: 'Resume data', type: ['string', 'number', 'integer', 'boolean', 'object', 'null'] },
      };
      const result = applyCompatLayer({
        schema: { type: 'object', properties, required: ['resumeData'] } as any,
        compatLayers: [layer],
        mode: 'jsonSchema',
      });

      expect((result as any).properties).toEqual(properties);
      expect((result as any).required).toEqual(['resumeData']);
    });
  });
});
