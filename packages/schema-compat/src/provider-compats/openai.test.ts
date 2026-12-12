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

    it('keeps recursive object structure only in the object branch', () => {
      const result = compat.processToJSONSchema(structuredClone(searchToolSchema) as any) as Record<string, any>;
      const filter = result.properties.filter;

      expect(filter).not.toHaveProperty('properties');
      expect(filter).not.toHaveProperty('required');
      expect(filter).not.toHaveProperty('additionalProperties');
      expect(filter).not.toHaveProperty('x-optional');
      expect(filter).not.toHaveProperty('type');

      const types = filter.anyOf.map((b: any) => b.type);
      expect(types).toEqual(['string', 'object', 'null']);

      expect(filter.description).toBe('Filter object or saved filter name');
      const objectBranch = filter.anyOf.find((b: any) => b.type === 'object');
      expect(objectBranch.properties.field).toEqual({ type: 'string' });
      expect(objectBranch.additionalProperties).toBe(false);
      expect(objectBranch.required).toEqual(['field', 'note']);
      expect(objectBranch['x-optional']).toEqual(['note']);

      const stringBranch = filter.anyOf.find((b: any) => b.type === 'string');
      expect(stringBranch).toEqual({ type: 'string' });
      expect(JSON.stringify(result).split('Filter object or saved filter name').length - 1).toBe(1);

      expect(result.required).toContain('filter');
      expect(result['x-optional']).toContain('filter');
      expect(result.additionalProperties).toBe(false);
    });

    it('keeps numeric format and range keywords only in the typed branch', () => {
      const schema = {
        type: 'object',
        properties: {
          pageSize: { type: 'integer', format: 'int32', description: 'Max files.' },
          ratio: { type: 'number', minimum: 0, maximum: 1, multipleOf: 0.5 },
          count: { type: ['integer', 'null'], format: 'int64', exclusiveMinimum: 0 },
        },
      };
      const result = compat.processToJSONSchema(structuredClone(schema) as any) as Record<string, any>;
      const { pageSize, ratio, count } = result.properties;

      expect(pageSize).toEqual({
        description: 'Max files.',
        anyOf: [{ type: 'integer', format: 'int32', description: 'Max files.' }, { type: 'null' }],
      });
      for (const keyword of ['minimum', 'maximum', 'multipleOf', 'format']) {
        expect(ratio).not.toHaveProperty(keyword);
      }
      expect(ratio.anyOf.map((b: any) => b.type)).toEqual(['number', 'null']);
      expect(ratio.description).toContain('greater than or equal to 0');
      expect(ratio.description).toContain('lower than or equal to 1');
      expect(ratio.description).toContain('multiple of 0.5');
      expect(count).toEqual({
        description: 'constraints: greater than 0',
        anyOf: [{ type: 'integer', format: 'int64' }, { type: 'null' }],
      });
    });

    it('keeps a string format on the string branch of a mixed string/integer type', () => {
      const schema = {
        type: 'object',
        properties: { when: { type: ['string', 'integer'], format: 'date-time' } },
      };
      const result = compat.processToJSONSchema(structuredClone(schema) as any) as Record<string, any>;
      const { when } = result.properties;

      expect(when).not.toHaveProperty('format');
      const [stringBranch, integerBranch, nullBranch] = when.anyOf;
      expect(stringBranch.type).toBe('string');
      expect(integerBranch).toEqual({ type: 'integer' });
      expect(nullBranch).toEqual({ type: 'null' });
      expect(stringBranch.format ?? stringBranch.description).toContain('date-time');
    });

    it('keeps a numeric format on the integer branch of a mixed string/integer type', () => {
      const schema = {
        type: 'object',
        properties: { size: { type: ['string', 'integer'], format: 'int32' } },
      };
      const result = compat.processToJSONSchema(structuredClone(schema) as any) as Record<string, any>;
      const { size } = result.properties;

      expect(size).not.toHaveProperty('format');
      expect(size.anyOf).toEqual([{ type: 'string' }, { type: 'integer', format: 'int32' }, { type: 'null' }]);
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

    it('keeps recursive object structure only in the object branch for single-type properties', () => {
      const result = compat.processToJSONSchema({
        type: 'object',
        properties: {
          filter: {
            type: 'object',
            description: 'Nested filter',
            properties: {
              field: { type: 'string', description: 'SINGLE_OBJECT_SENTINEL' },
              operator: { type: 'string' },
            },
            required: ['field', 'operator'],
            additionalProperties: false,
            anyOf: [
              {
                type: 'object',
                properties: {
                  operator: { type: 'string' },
                  field: { description: 'SINGLE_OBJECT_SENTINEL', type: 'string' },
                },
                required: ['operator', 'field'],
                additionalProperties: false,
              },
              { type: 'null' },
            ],
          },
        },
        required: [],
      } as any) as Record<string, any>;

      const filter = result.properties.filter;
      expect(filter).not.toHaveProperty('properties');
      expect(filter).not.toHaveProperty('required');
      expect(filter).not.toHaveProperty('additionalProperties');
      expect(filter).not.toHaveProperty('x-optional');
      expect(filter).not.toHaveProperty('type');
      expect(filter.description).toBe('Nested filter');

      const objectBranch = filter.anyOf.find((b: any) => b.type === 'object');
      expect(objectBranch.properties).toEqual({
        field: {
          type: 'string',
          description: 'SINGLE_OBJECT_SENTINEL',
        },
        operator: { type: 'string' },
      });
      expect(objectBranch.required).toEqual(['field', 'operator']);
      expect(objectBranch.additionalProperties).toBe(false);
      expect(filter.anyOf.find((b: any) => b.type === 'null')).toEqual({ type: 'null' });
      expect(JSON.stringify(filter).split('SINGLE_OBJECT_SENTINEL').length - 1).toBe(1);
    });

    it('keeps enum and const constraints out of the null branch for single-type properties', async () => {
      const schema = {
        type: 'object',
        properties: {
          filter: {
            type: 'object',
            enum: [{ field: 'name' }],
            properties: { field: { type: 'string' } },
            required: ['field'],
            additionalProperties: false,
          },
          tags: {
            type: 'array',
            const: ['stable'],
            items: { type: 'string' },
          },
        },
        required: [],
      } as any;
      const compatSchema = compat.processToCompatSchema(schema);
      const result = compatSchema['~standard'].jsonSchema.input({ target: 'draft-07' }) as Record<string, any>;

      const filter = result.properties.filter;
      expect(filter).not.toHaveProperty('enum');
      expect(filter.anyOf).toEqual([
        {
          type: 'object',
          enum: [{ field: 'name' }],
          properties: { field: { type: 'string' } },
          required: ['field'],
          additionalProperties: false,
        },
        { type: 'null' },
      ]);

      const tags = result.properties.tags;
      expect(tags).not.toHaveProperty('const');
      expect(tags.anyOf).toEqual([{ type: 'array', items: { type: 'string' }, const: ['stable'] }, { type: 'null' }]);

      const nullResult: any = await compatSchema['~standard'].validate({ filter: null, tags: null });
      expect(nullResult).not.toHaveProperty('issues');
      expect(nullResult.value).toEqual({ filter: undefined, tags: undefined });
    });

    it('preserves meaningful anyOf and oneOf constraints inside the non-null branch', () => {
      const result = compat.processToJSONSchema({
        type: 'object',
        properties: {
          anyFilter: {
            type: 'object',
            anyOf: [
              { properties: { kind: { const: 'x' } }, required: ['kind'] },
              { properties: { kind: { const: 'y' } }, required: ['kind'] },
            ],
            properties: { kind: { type: 'string' } },
            required: ['kind'],
            additionalProperties: false,
          },
          oneFilter: {
            type: 'object',
            oneOf: [
              { properties: { kind: { const: 'x' } }, required: ['kind'] },
              { properties: { kind: { const: 'y' } }, required: ['kind'] },
            ],
            properties: { kind: { type: 'string' } },
            required: ['kind'],
            additionalProperties: false,
          },
          arrayFilter: {
            type: 'array',
            items: { type: 'string' },
            anyOf: [{ maxItems: 0 }, { minItems: 2 }],
          },
        },
        required: [],
      } as any) as Record<string, any>;

      const anyObjectBranch = result.properties.anyFilter.anyOf.find((branch: any) => branch.type === 'object');
      expect(anyObjectBranch.anyOf).toHaveLength(2);
      expect(result.properties.anyFilter).not.toHaveProperty('oneOf');

      const oneObjectBranch = result.properties.oneFilter.anyOf.find((branch: any) => branch.type === 'object');
      expect(oneObjectBranch.oneOf).toHaveLength(2);
      expect(result.properties.oneFilter).not.toHaveProperty('oneOf');

      const arrayObjectBranch = result.properties.arrayFilter.anyOf.find((branch: any) => branch.type === 'array');
      expect(arrayObjectBranch.anyOf).toHaveLength(2);

      const validate = new Ajv({ strict: false }).compile(result);
      expect(validate({ anyFilter: null, oneFilter: null, arrayFilter: null })).toBe(true);
      expect(validate({ anyFilter: { kind: 'x' }, oneFilter: { kind: 'y' }, arrayFilter: ['a', 'b'] })).toBe(true);
      expect(validate({ anyFilter: null, oneFilter: null, arrayFilter: [] })).toBe(true);
      expect(validate({ anyFilter: { kind: 'z' }, oneFilter: { kind: 'x' }, arrayFilter: null })).toBe(false);
      expect(validate({ anyFilter: { kind: 'x' }, oneFilter: { kind: 'z' }, arrayFilter: null })).toBe(false);
      expect(validate({ anyFilter: null, oneFilter: null, arrayFilter: ['a'] })).toBe(false);
    });

    it('keeps items only in the array branch for array/string unions', () => {
      const result = compat.processToJSONSchema({
        type: 'object',
        properties: {
          tags: {
            type: ['array', 'string'],
            items: { type: 'string' },
          },
        },
        required: [],
      } as any) as Record<string, any>;

      const tags = result.properties.tags;
      expect(tags).not.toHaveProperty('items');

      const arrayBranch = tags.anyOf.find((b: any) => b.type === 'array');
      expect(arrayBranch.items).toEqual({ type: 'string' });

      const stringBranch = tags.anyOf.find((b: any) => b.type === 'string');
      expect(stringBranch).toEqual({ type: 'string' });
    });

    it('preserves meaningful constraints for nullable multi-type properties', () => {
      const result = compat.processToJSONSchema({
        type: 'object',
        properties: {
          unionValue: {
            type: ['object', 'string'],
            properties: { kind: { const: 'x' } },
            required: ['kind'],
            additionalProperties: false,
            anyOf: [
              { type: 'string', enum: ['ok', 'blocked'] },
              {
                type: 'object',
                properties: { kind: { const: 'x' } },
                required: ['kind'],
                additionalProperties: false,
              },
            ],
          },
          oneValue: {
            type: ['object', 'string'],
            properties: { kind: { const: 'x' } },
            required: ['kind'],
            additionalProperties: false,
            oneOf: [
              { type: 'string', const: 'ok' },
              {
                type: 'object',
                properties: { kind: { const: 'x' } },
                required: ['kind'],
                additionalProperties: false,
              },
            ],
          },
          notValue: {
            type: ['string', 'number'],
            not: { const: 'blocked' },
          },
          conditionalValue: {
            type: ['string', 'number'],
            if: { type: 'string' },
            then: { minLength: 2 },
            else: { minimum: 2 },
          },
        },
        required: [],
      } as any) as Record<string, any>;

      for (const property of Object.values(result.properties) as any[]) {
        expect(property.anyOf.find((branch: any) => branch.type === 'null')).toEqual({ type: 'null' });
      }
      for (const branch of result.properties.unionValue.anyOf.filter((branch: any) => branch.type !== 'null')) {
        expect(branch.anyOf).toHaveLength(2);
      }
      for (const branch of result.properties.oneValue.anyOf.filter((branch: any) => branch.type !== 'null')) {
        expect(branch.oneOf).toHaveLength(2);
      }
      for (const branch of result.properties.notValue.anyOf.filter((branch: any) => branch.type !== 'null')) {
        expect(branch.not).toEqual(expect.any(Object));
      }
      for (const branch of result.properties.conditionalValue.anyOf.filter((branch: any) => branch.type !== 'null')) {
        expect(branch.if).toEqual(expect.any(Object));
        expect(branch.then).toEqual(expect.any(Object));
        expect(branch.else).toEqual(expect.any(Object));
      }

      const validate = new Ajv({ strict: false }).compile(result);
      expect(validate({ unionValue: null, oneValue: null, notValue: null, conditionalValue: null })).toBe(true);
      expect(validate({ unionValue: { kind: 'x' }, oneValue: 'ok', notValue: 'ok', conditionalValue: 'ok' })).toBe(
        true,
      );
      expect(validate({ unionValue: 'blocked', oneValue: { kind: 'x' }, notValue: 2, conditionalValue: 2 })).toBe(true);
      expect(validate({ unionValue: 'invalid', oneValue: null, notValue: null, conditionalValue: null })).toBe(false);
      expect(validate({ unionValue: null, oneValue: 'invalid', notValue: null, conditionalValue: null })).toBe(false);
      expect(validate({ unionValue: null, oneValue: null, notValue: 'blocked', conditionalValue: null })).toBe(false);
      expect(validate({ unionValue: null, oneValue: null, notValue: null, conditionalValue: 'x' })).toBe(false);
      expect(validate({ unionValue: null, oneValue: null, notValue: null, conditionalValue: 1 })).toBe(false);
    });

    it('keeps semantically equal object const and enum values for nullable multi-type properties', () => {
      const result = compat.processToJSONSchema({
        type: 'object',
        properties: {
          value: {
            type: ['object', 'string'],
            const: { first: 1, second: 2 },
            enum: [{ second: 2, first: 1 }],
            properties: {
              first: { type: 'number' },
              second: { type: 'number' },
            },
            required: ['first', 'second'],
            additionalProperties: false,
          },
        },
        required: [],
      } as any) as Record<string, any>;

      expect(result.properties.value.enum).toEqual([{ first: 1, second: 2 }, null]);
      const validate = new Ajv({ strict: false }).compile(result);
      expect(validate({ value: null })).toBe(true);
      expect(validate({ value: { second: 2, first: 1 } })).toBe(true);
      expect(validate({ value: { first: 1, second: 3 } })).toBe(false);
    });

    it('compares const JSON values without treating nested keys as schema keywords', () => {
      const result = compat.processToJSONSchema({
        type: 'object',
        properties: {
          value: {
            type: 'object',
            properties: {
              required: { type: 'array', items: { type: 'string' } },
            },
            required: ['required'],
            additionalProperties: false,
            const: { required: ['first', 'second'] },
            anyOf: [
              {
                type: 'object',
                properties: {
                  required: { type: 'array', items: { type: 'string' } },
                },
                required: ['required'],
                additionalProperties: false,
                const: { required: ['second', 'first'] },
              },
              { type: 'null' },
            ],
          },
        },
        required: [],
      } as any) as Record<string, any>;

      const objectBranch = result.properties.value.anyOf.find((branch: any) => branch.type === 'object');
      expect(objectBranch.anyOf).toHaveLength(2);

      const validate = new Ajv({ strict: false }).compile(result);
      expect(validate({ value: null })).toBe(true);
      expect(validate({ value: { required: ['first', 'second'] } })).toBe(false);
      expect(validate({ value: { required: ['second', 'first'] } })).toBe(false);
    });

    it('preserves meaningful constraints for nullable single-type primitive properties', () => {
      const result = compat.processToJSONSchema({
        type: 'object',
        properties: {
          choice: {
            type: 'string',
            anyOf: [{ const: 'a' }, { const: 'b' }],
          },
          excluded: {
            type: 'string',
            not: { const: 'blocked' },
          },
        },
        required: [],
      } as any) as Record<string, any>;

      const choiceBranch = result.properties.choice.anyOf.find((branch: any) => branch.type === 'string');
      expect(choiceBranch.anyOf).toHaveLength(2);
      const excludedBranch = result.properties.excluded.anyOf.find((branch: any) => branch.type === 'string');
      expect(excludedBranch.not).toEqual(expect.any(Object));
      expect(result.properties.excluded).not.toHaveProperty('not');

      const validate = new Ajv({ strict: false }).compile(result);
      expect(validate({ choice: null, excluded: null })).toBe(true);
      expect(validate({ choice: 'a', excluded: 'ok' })).toBe(true);
      expect(validate({ choice: 'b', excluded: 'allowed' })).toBe(true);
      expect(validate({ choice: 'c', excluded: null })).toBe(false);
      expect(validate({ choice: null, excluded: 'blocked' })).toBe(false);
    });

    it('handles type arrays that already include null', () => {
      const result = compat.processToJSONSchema({
        type: 'object',
        properties: {
          value: { type: ['string', 'null'], minLength: 2 },
        },
        required: [],
      } as any) as Record<string, any>;

      const value = result.properties.value;
      // string constraints were already folded into the description by preprocessing
      expect(value.anyOf).toEqual([{ type: 'string' }, { type: 'null' }]);
      expect(value.description).toContain('minimum length 2');
      expect(value).not.toHaveProperty('type');
      expect(value).not.toHaveProperty('minLength');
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

    it('keeps multi-type enum constraints once while accepting optional nulls', async () => {
      const compatSchema = compat.processToCompatSchema({
        type: 'object',
        properties: {
          mode: { type: ['string', 'integer'], enum: ['fast', 'slow', 1, 2] },
        },
        required: [],
      } as any);
      const result = compatSchema['~standard'].jsonSchema.input({ target: 'draft-07' }) as Record<string, any>;

      const mode = result.properties.mode;
      expect(mode.enum).toEqual(['fast', 'slow', 1, 2, null]);
      expect(mode.anyOf).toEqual([{ type: 'string' }, { type: 'integer' }, { type: 'null' }]);
      expect(JSON.stringify(mode).split('"enum"').length - 1).toBe(1);

      const nullResult: any = await compatSchema['~standard'].validate({ mode: null });
      expect(nullResult).not.toHaveProperty('issues');
      expect(nullResult.value).toEqual({ mode: undefined });

      const validResult: any = await compatSchema['~standard'].validate({ mode: 'fast' });
      expect(validResult).not.toHaveProperty('issues');
      const invalidResult: any = await compatSchema['~standard'].validate({ mode: 'invalid' });
      expect(invalidResult).toHaveProperty('issues');
    });

    it('grows linearly for reordered nested single-type optional objects', () => {
      function reverseSchemaOrder(value: unknown): unknown {
        if (Array.isArray(value)) return value.map(reverseSchemaOrder).reverse();
        if (!value || typeof value !== 'object') return value;
        return Object.fromEntries(
          Object.entries(value)
            .reverse()
            .map(([key, child]) => [key, reverseSchemaOrder(child)]),
        );
      }

      function nested(depth: number): Record<string, any> {
        if (depth === 0) {
          return {
            type: 'object',
            properties: {
              sentinel: { type: 'string', description: 'SINGLE_TYPE_SENTINEL' },
              sibling: { type: 'number' },
            },
            required: ['sentinel', 'sibling'],
            additionalProperties: false,
          };
        }
        const child = nested(depth - 1);
        return {
          type: 'object',
          properties: {
            filter: {
              type: 'object',
              properties: { child },
              required: ['child'],
              additionalProperties: false,
              anyOf: [
                {
                  type: 'object',
                  properties: { child: reverseSchemaOrder(child) },
                  required: ['child'],
                  additionalProperties: false,
                },
                { type: 'null' },
              ],
            },
          },
          required: [],
          additionalProperties: false,
        };
      }

      const sizes: number[] = [];
      for (const depth of [1, 2, 8]) {
        const json = JSON.stringify(compat.processToJSONSchema(nested(depth) as any));
        expect(json.split('SINGLE_TYPE_SENTINEL').length - 1).toBe(1);
        sizes.push(json.length);
      }

      const perLevel = sizes[1]! - sizes[0]!;
      expect(sizes[2]!).toBe(sizes[1]! + 6 * perLevel);
    });

    it('grows linearly for nested multi-type optional properties', () => {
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

      const sizes: number[] = [];
      for (const depth of [1, 2, 8]) {
        const json = JSON.stringify(compat.processToJSONSchema(nested(depth) as any));
        expect(json.split('SENTINEL_MARKER').length - 1).toBe(1);
        sizes.push(json.length);
      }

      const perLevel = sizes[1]! - sizes[0]!;
      expect(sizes[2]!).toBe(sizes[1]! + 6 * perLevel);
    });

    it('allows null for optional typed scalar enum and const properties', async () => {
      const schema = {
        type: 'object',
        properties: {
          encoding: { type: 'string', enum: ['utf8', 'base64'] },
          kind: { type: 'string', const: 'input' },
          requiredEncoding: { type: 'string', enum: ['utf8', 'base64'] },
          requiredKind: { type: 'string', const: 'input' },
        },
        required: ['requiredEncoding', 'requiredKind'],
      } as const;
      const compatSchema = compat.processToCompatSchema(schema);
      const result = compatSchema['~standard'].jsonSchema.input({ target: 'draft-07' }) as Record<string, any>;

      const encoding = result.properties.encoding;
      expect(encoding).not.toHaveProperty('enum');
      expect(encoding.anyOf).toEqual([{ type: 'string', enum: ['utf8', 'base64'] }, { type: 'null' }]);

      const kind = result.properties.kind;
      expect(kind).not.toHaveProperty('const');
      expect(kind.anyOf).toEqual([{ type: 'string', const: 'input' }, { type: 'null' }]);

      const validate = new Ajv({ strict: false }).compile(result);
      expect(validate({ encoding: null, kind: null, requiredEncoding: 'utf8', requiredKind: 'input' })).toBe(true);
      expect(validate({ encoding: 'base64', kind: 'input', requiredEncoding: 'utf8', requiredKind: 'input' })).toBe(
        true,
      );
      expect(validate({ encoding: 'hex', kind: 'output', requiredEncoding: 'utf8', requiredKind: 'input' })).toBe(
        false,
      );
      expect(validate({ encoding: null, kind: null, requiredEncoding: null, requiredKind: null })).toBe(false);

      const nullResult: any = await compatSchema['~standard'].validate({
        encoding: null,
        kind: null,
        requiredEncoding: 'utf8',
        requiredKind: 'input',
      });
      expect(nullResult).not.toHaveProperty('issues');
      expect(nullResult.value).toEqual({
        encoding: undefined,
        kind: undefined,
        requiredEncoding: 'utf8',
        requiredKind: 'input',
      });
    });
  });

  // Zod 4 emits a typeless `oneOf` for discriminated unions and z.xor. OpenAI rejects it when it is
  // wrapped in a nullable `anyOf`, so it must reach the provider as a plain `anyOf`.
  // See https://github.com/mastra-ai/mastra/issues/32376
  describe('typeless oneOf (zod 4 discriminated unions)', () => {
    const cat = z.object({ kind: z.literal('cat'), name: z.string(), lives: z.number().optional() });
    const dog = z.object({ kind: z.literal('dog'), name: z.string(), breed: z.string().optional() });
    const pet = z.discriminatedUnion('kind', [cat, dog]);

    const objectBranchKinds = (union: any) =>
      union.anyOf.filter((branch: any) => branch.type === 'object').map((branch: any) => branch.properties.kind.const);
    const nullBranchCount = (union: any) => union.anyOf.filter((branch: any) => branch.type === 'null').length;

    function expectPlainPetUnion(union: any) {
      expect(union).not.toHaveProperty('oneOf');
      expect(union.anyOf).toHaveLength(2);
      expect(objectBranchKinds(union)).toEqual(['cat', 'dog']);
      expect(nullBranchCount(union)).toBe(0);
    }

    it('emits a required discriminated union property as a plain anyOf', () => {
      const json = compat.processToAISDKSchema(z.object({ pet })).jsonSchema as any;

      expectPlainPetUnion(json.properties.pet);
      expect(json.required).toEqual(['pet']);

      const validate = new Ajv({ strict: false }).compile(json);
      expect(validate({ pet: { kind: 'cat', name: 'a', lives: null } })).toBe(true);
      expect(validate({ pet: { kind: 'dog', name: 'a', breed: 'lab' } })).toBe(true);
      expect(validate({ pet: null })).toBe(false);
    });

    it('emits a root discriminated union as a plain anyOf', () => {
      const json = compat.processToJSONSchema(pet) as any;

      expectPlainPetUnion(json);
    });

    it('adds exactly one null branch to an optional discriminated union property', async () => {
      const schema = z.object({ pet: pet.optional() });
      const json = compat.processToAISDKSchema(schema).jsonSchema as any;

      expect(json.properties.pet).not.toHaveProperty('oneOf');
      expect(objectBranchKinds(json.properties.pet)).toEqual(['cat', 'dog']);
      expect(nullBranchCount(json.properties.pet)).toBe(1);
      expect(json.required).toEqual(['pet']);

      const result: any = await compat.processToCompatSchema(schema)['~standard'].validate({ pet: null });
      expect(result).not.toHaveProperty('issues');
      expect(result.value).toEqual({ pet: undefined });
    });

    it('emits discriminated union array items as a plain anyOf', () => {
      const json = compat.processToJSONSchema(z.object({ pets: z.array(pet) })) as any;

      expectPlainPetUnion(json.properties.pets.items);
    });

    it('emits z.xor and raw typeless oneOf properties as a plain anyOf', () => {
      const xorJson = compat.processToJSONSchema(z.object({ pet: z.xor([cat, dog]) })) as any;
      expectPlainPetUnion(xorJson.properties.pet);

      const rawJson = compat.processToJSONSchema({
        type: 'object',
        properties: {
          value: { oneOf: [{ type: 'string' }, { type: 'number' }] },
        },
        required: ['value'],
      } as any) as any;
      expect(rawJson.properties.value).toEqual({ anyOf: [{ type: 'string' }, { type: 'number' }] });
    });

    it('strips null optional fields in every branch of a discriminated union', async () => {
      const schema = z.object({ pet });
      const aiSdkSchema = compat.processToAISDKSchema(schema);
      const compatSchema = compat.processToCompatSchema(schema);

      for (const [input, expected] of [
        [{ pet: { kind: 'cat', name: 'a', lives: null } }, { pet: { kind: 'cat', name: 'a', lives: undefined } }],
        [{ pet: { kind: 'dog', name: 'a', breed: null } }, { pet: { kind: 'dog', name: 'a', breed: undefined } }],
      ] as const) {
        const aiSdkResult: any = await aiSdkSchema.validate!(structuredClone(input));
        expect(aiSdkResult.success).toBe(true);
        expect(aiSdkResult.value).toEqual(expected);

        const compatResult: any = await compatSchema['~standard'].validate(structuredClone(input));
        expect(compatResult).not.toHaveProperty('issues');
        expect(compatResult.value).toEqual(expected);
      }
    });

    // A literal on one branch of an ordinary union is not a discriminator: the first branch also accepts
    // `kind: 'dog'`, and it is the only one where `note: null` is valid (as an omitted optional field).
    it('does not route an ordinary union by a const that only some branches have', async () => {
      const schema = z.object({
        pet: z.union([
          z.object({ kind: z.string(), note: z.string().optional() }),
          z.object({ kind: z.literal('dog'), note: z.number() }),
        ]),
      });
      const input = { pet: { kind: 'dog', note: null } };
      const expected = { pet: { kind: 'dog', note: undefined } };

      const aiSdkResult: any = await compat.processToAISDKSchema(schema).validate!(structuredClone(input));
      expect(aiSdkResult.success).toBe(true);
      expect(aiSdkResult.value).toEqual(expected);

      const compatSchema = compat.processToCompatSchema(schema);
      const compatResult: any = await compatSchema['~standard'].validate(structuredClone(input));
      expect(compatResult).not.toHaveProperty('issues');
      expect(compatResult.value).toEqual(expected);
    });

    // Several branches have every key of the value; only the ones whose property types accept it may
    // turn a null optional field into undefined.
    it('picks a union branch whose property types accept the value', async () => {
      const schema = z.object({
        pet: z.union([
          z.object({ value: z.null() }),
          z.object({ value: z.string().optional(), extra: z.number() }),
          z.object({ value: z.null(), extra: z.string() }),
        ]),
      });
      const aiSdkSchema = compat.processToAISDKSchema(schema);
      const compatSchema = compat.processToCompatSchema(schema);

      for (const [input, expected] of [
        [{ pet: { value: null, extra: 'x' } }, { pet: { value: null } }],
        [{ pet: { value: null, extra: 1 } }, { pet: { value: undefined, extra: 1 } }],
      ] as const) {
        const aiSdkResult: any = await aiSdkSchema.validate!(structuredClone(input));
        expect(aiSdkResult.success).toBe(true);
        expect(aiSdkResult.value).toEqual(expected);

        const compatResult: any = await compatSchema['~standard'].validate(structuredClone(input));
        expect(compatResult).not.toHaveProperty('issues');
        expect(compatResult.value).toEqual(expected);
      }
    });

    it('emits a plain anyOf for OpenAI reasoning models', () => {
      const reasoningCompat = new OpenAIReasoningSchemaCompatLayer({
        provider: 'openai',
        modelId: 'o3',
        supportsStructuredOutputs: false,
      });
      const json = reasoningCompat.processToAISDKSchema(z.object({ pet })).jsonSchema as any;

      expectPlainPetUnion(json.properties.pet);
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
