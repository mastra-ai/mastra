import { describe, it, expect } from 'vitest';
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
