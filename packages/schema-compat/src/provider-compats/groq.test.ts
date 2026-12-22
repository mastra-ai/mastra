import { compile } from '@mastra/schema-compat/validation-runtime';
import type { JSONSchema7 } from 'json-schema';
import { describe, it, expect } from 'vitest';
import { z } from 'zod/v4';
import type { ModelInformation } from '../types';
import { OpenAISchemaCompatLayer } from './openai';
import { createSuite, createOpenAISuite } from './test-suite';

describe('GroqSchemaCompatLayer', () => {
  const modelInfo: ModelInformation = {
    provider: 'groq.chat',
    modelId: 'llama-3.1-8b-instant',
    supportsStructuredOutputs: false,
  };

  const layer = new OpenAISchemaCompatLayer(modelInfo);
  createSuite(layer);
  createOpenAISuite(layer);

  it('merges nested Groq intersections even without strict generation', () => {
    const schema = new OpenAISchemaCompatLayer(modelInfo, { strict: false }).processToJSONSchema({
      type: 'object',
      properties: {
        value: {
          allOf: [
            { type: 'object', properties: { key: { type: 'string' } }, required: ['key'] },
            {
              type: 'object',
              properties: { count: { type: 'number' }, note: { type: 'string' } },
              required: ['count'],
            },
          ],
        },
      },
    });
    expect(schema.properties?.value).toMatchObject({
      type: 'object',
      required: ['key', 'count'],
      properties: { key: { type: 'string' }, count: { type: 'number' }, note: { type: 'string' } },
    });
    expect(schema.properties?.value).not.toHaveProperty('allOf');
  });

  describe('shouldApply', () => {
    it.each([
      ['should apply for groq models', 'groq.chat', 'llama-3.1-8b-instant', true],
      ['should apply for groq llama-3.3-70b model', 'groq.chat', 'llama-3.3-70b-versatile', true],
      ['should apply for groq mixtral model', 'groq.chat', 'mixtral-8x7b-32768', true],
      ['should not apply for non-Groq models', 'anthropic', 'claude-3-5-sonnet-20241022', false],
    ] as const)('%s', (_title, provider, modelId, expected) => {
      const modelInfo: ModelInformation = {
        provider,
        modelId,
        supportsStructuredOutputs: false,
      };

      const layer = new OpenAISchemaCompatLayer(modelInfo);
      expect(layer.shouldApply()).toBe(expected);
    });

    describe('getSchemaTarget', () => {
      it('should return jsonSchema7', () => {
        const modelInfo: ModelInformation = {
          provider: 'groq.chat',
          modelId: 'llama-3.1-8b-instant',
          supportsStructuredOutputs: false,
        };

        const layer = new OpenAISchemaCompatLayer(modelInfo);
        expect(layer.getSchemaTarget()).toBe('jsonSchema7');
      });
    });
  });
});

it.each(['groq.chat', 'openai.responses'])(
  'keeps enclosing and branch optionals when reading oneOf on %s',
  async provider => {
    const layer = new OpenAISchemaCompatLayer(
      { provider, modelId: 'gpt-4.1', supportsStructuredOutputs: false },
      { strict: false },
    );
    const schema = layer.processToCompatSchema({
      type: 'object',
      properties: { note: { type: 'string' } },
      oneOf: ['a', 'b'].map(kind => ({
        type: 'object',
        properties: { kind: { const: kind }, [kind]: { type: 'number' } },
        required: ['kind'],
      })),
    });
    const result = await schema['~standard'].validate({ kind: 'b', note: null, b: null });
    expect(result).toEqual({ value: { kind: 'b', note: undefined, b: undefined } });
  },
);

it('keeps Groq intersections that constrain additional keys', () => {
  const layer = new OpenAISchemaCompatLayer(
    { provider: 'groq.chat', modelId: 'openai/gpt-oss-120b', supportsStructuredOutputs: false },
    { strict: false },
  );
  const labels = { allOf: [{ type: 'object' as const, additionalProperties: { type: 'string' as const } }] };
  const wire = layer.processToJSONSchema({ type: 'object', properties: { labels } });
  expect(wire.properties?.labels).toEqual(labels);
});

it('retains a false Groq intersection member rather than allowing every value', () => {
  const layer = new OpenAISchemaCompatLayer(
    { provider: 'groq.chat', modelId: 'openai/gpt-oss-120b', supportsStructuredOutputs: false },
    { strict: false },
  );
  const wire = layer.processToJSONSchema({ type: 'object', properties: { blocked: { allOf: [false] } } });
  expect(wire.properties?.blocked).toEqual({ allOf: [false] });
});

describe('non-strict Groq arguments', () => {
  const layer = new OpenAISchemaCompatLayer(
    { provider: 'groq.chat', modelId: 'openai/gpt-oss-120b', supportsStructuredOutputs: false },
    { strict: false },
  );
  it.each(['closed', 'reference', 'unknown', 'overlap', 'open'])(
    'preserves %s intersection constraints and a valid witness',
    async mode => {
      let seed = 74107;
      for (let i = 0; i < 5; i++) {
        seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
        const key = `k${seed % 97}`;
        const a: JSONSchema7 = { type: 'object', properties: { [key]: { type: 'string' } }, required: [key] };
        const b: JSONSchema7 = { type: 'object', properties: { count: { type: 'number' } }, required: ['count'] };
        if (mode === 'closed') {
          a.additionalProperties = false;
          b.required = [];
        }
        if (mode === 'overlap') b.properties = { ...b.properties, [key]: { type: 'string', minLength: 1 } };
        if (mode === 'unknown') Object.assign(a, { 'x-custom': true });
        const first = mode === 'reference' ? { $ref: '#/definitions/Base' } : a;
        const schema: JSONSchema7 = {
          type: 'object',
          properties: { value: { allOf: i % 2 ? [first, b] : [b, first] } },
          required: ['value'],
          definitions: { Base: a },
        };
        const wire = layer.processToJSONSchema(schema);
        const original = compile(schema);
        const sent = compile(wire);
        const valid = { value: { [key]: 'x', ...(mode === 'closed' ? {} : { count: i }) } };
        expect(original.validate(valid)).toBe(true);
        expect(sent.validate(valid)).toBe(true);
        const compat = layer.processToCompatSchema(schema);
        expect(await compat['~standard'].validate(valid)).toEqual({ value: valid });
        for (const value of [{}, { [key]: 'x' }, { [key]: 'x', count: i }, { count: i }, { [key]: '', count: i }]) {
          if (!original.validate({ value })) expect(sent.validate({ value })).toBe(false);
        }
        if (mode === 'open') {
          expect(wire.properties?.value).not.toHaveProperty('allOf');
          expect(wire.properties?.value).not.toHaveProperty('additionalProperties');
        } else expect(wire.properties?.value).toHaveProperty('allOf');
      }
    },
  );
  it.each(['oneOf', 'anyOf'])('accepts enclosing and branch fields together in %s', keyword => {
    const wire = layer.processToJSONSchema({
      type: 'object',
      properties: {
        value: {
          type: 'object',
          properties: { name: { type: 'string' } },
          required: ['name'],
          [keyword]: [{ type: 'object', properties: { count: { type: 'integer' } }, required: ['count'] }],
        },
      },
    });
    expect(compile(wire).validate({ value: { name: 'x', count: 2 } })).toBe(true);
  });
  it('keeps an undeclared required key possible on a plain object', () => {
    const wire = layer.processToJSONSchema({
      type: 'object',
      properties: { name: { type: 'string' } },
      required: ['count'],
    });
    expect(compile(wire).validate({ name: 'x', count: 2 })).toBe(true);
  });
  it('keeps legacy Zod inputs open unless explicitly strict', () => {
    const original = z.object({ name: z.string(), child: z.strictObject({ label: z.string() }) });
    // Zod 4.1 exposes validation but not the Standard JSON Schema converter.
    const legacy = Object.create(original, {
      '~standard': { value: { version: 1, vendor: 'zod', validate: original['~standard'].validate } },
    });
    const wire = layer.processToJSONSchema(legacy);
    expect(wire).not.toHaveProperty('additionalProperties');
    expect(wire.properties?.child).toMatchObject({ additionalProperties: false });
  });
  it.each([1, 2, 3])('visits each shared settings object once across %i levels', async depth => {
    let visits = 0;
    const date = '2026-01-02T00:00:00Z';
    const settings = { $ref: '#/definitions/Settings' };
    const properties = { settings, note: { type: 'string' } };
    const section = {
      type: 'object',
      properties,
      oneOf: [{ type: 'object', properties: { settings, label: { type: 'string' } } }],
    };
    let node: Record<string, unknown> = { type: 'object', properties: {} };
    let input: Record<string, unknown> = {};
    let expected: Record<string, unknown> = {};
    for (let i = 0; i < depth; i++) {
      node = { type: 'object', properties: { section, next: node } };
      const value = new Proxy(
        { when: date },
        {
          set(target, key, v) {
            if (key === 'when') visits++;
            return Reflect.set(target, key, v);
          },
        },
      );
      input = { section: { settings: value, note: null, label: null }, next: input };
      expected = { section: { settings: { when: new Date(date) }, note: undefined, label: undefined }, next: expected };
    }
    const json = () => ({
      ...node,
      definitions: { Settings: { type: 'object', properties: { when: { type: 'string', 'x-date': true } } } },
    });
    const schema = layer.processToCompatSchema({
      '~standard': {
        version: 1,
        vendor: 'fixture',
        jsonSchema: { input: json, output: json },
        validate: (value: unknown) => ({ value }),
      },
    });
    const result = await schema['~standard'].validate(input);
    expect(result).toStrictEqual({ value: expected });
    expect(visits).toBe(depth);
  });

  it('decodes both sides of a shared oneOf property', async () => {
    const config = (key: string): JSONSchema7 => ({ type: 'object', properties: { [key]: { type: 'string' } } });
    const schema = layer.processToCompatSchema({
      type: 'object',
      properties: {
        value: {
          type: 'object',
          properties: { config: config('q') },
          oneOf: ['a', 'b'].map(kind => ({
            type: 'object' as const,
            properties: { kind: { const: kind }, config: config(kind) },
            required: ['kind'],
          })),
        },
      },
    });
    expect(await schema['~standard'].validate({ value: { kind: 'b', config: { q: null, b: null } } })).toEqual({
      value: { value: { kind: 'b', config: { q: undefined, b: undefined } } },
    });
  });
});

it('does not close a merged Groq object against a required but undeclared key', () => {
  const layer = new OpenAISchemaCompatLayer(
    { provider: 'groq.chat', modelId: 'openai/gpt-oss-120b', supportsStructuredOutputs: false },
    { strict: false },
  );
  const wire = layer.processToJSONSchema({
    type: 'object',
    properties: {
      value: {
        allOf: [
          { type: 'object', properties: { name: { type: 'string' } } },
          { type: 'object', required: ['count'] },
        ],
      },
    },
  });
  expect(compile(wire).validate({ value: { name: 'x', count: 2 } })).toBe(true);
});
