import Ajv from 'ajv';
import { describe, expect, it } from 'vitest';
import { z } from 'zod/v4';
import { standardSchemaToJSONSchema } from '../standard-schema/standard-schema';
import { GoogleSchemaCompatLayer } from './google';

const layer = new GoogleSchemaCompatLayer({
  modelId: 'gemini-2.5-flash',
  provider: 'google.generative-ai',
  supportsStructuredOutputs: false,
  specificationVersion: 'v4',
});

describe('GoogleSchemaCompatLayer for AI SDK 7 models (#33577)', () => {
  const schema = z.object({
    // A field that is itself called "nullable" is data, not the keyword.
    nullable: z.boolean(),
    list: z.array(z.object({ note: z.string().nullable() })).nullable(),
    either: z.union([z.string(), z.number()]).nullable(),
    when: z.date().nullable(),
  });

  it('writes null as JSON Schema at every depth', () => {
    for (const json of [
      standardSchemaToJSONSchema(layer.processToCompatSchema(schema), { io: 'input' }),
      layer.processToAISDKSchema(schema).jsonSchema,
    ]) {
      expect(JSON.stringify(json)).not.toContain('"nullable":true');
      expect(json.properties).toMatchObject({
        nullable: { type: 'boolean' },
      });
      const validate = new Ajv({ strict: false, validateFormats: false }).compile(json);
      const input = { nullable: true, list: [{ note: null }], either: null, when: null };
      expect(validate(input)).toBe(true);
      expect(validate({ ...input, list: null })).toBe(true);
      expect(validate({ ...input, list: [{ note: 'ok' }], either: 'text', when: '2026-01-02T00:00:00Z' })).toBe(true);
      expect(validate({ ...input, either: 42 })).toBe(true);
      expect(validate({ ...input, either: true })).toBe(false);
      expect(validate({ ...input, list: [{ note: 42 }] })).toBe(false);
      expect(validate({ ...input, when: 42 })).toBe(false);
    }
  });

  it('lets null through a type set beside anyOf', () => {
    const target = z.union([z.object({ id: z.string() }), z.object({ url: z.string() })]).meta({ type: 'object' });
    const json = standardSchemaToJSONSchema(layer.processToCompatSchema(z.object({ target: target.nullable() })), {
      io: 'input',
    });

    const validate = new Ajv({ strict: false }).compile(json);
    expect(validate({ target: null })).toBe(true);
    expect(validate({ target: { id: '123' } })).toBe(true);
    expect(validate({ target: { url: 'https://example.com' } })).toBe(true);
    expect(validate({ target: {} })).toBe(false);
    expect(validate({ target: 'not an object' })).toBe(false);
  });

  it('validates unrestricted arrays without changing nested values', async () => {
    const compat = layer.processToCompatSchema(
      z.object({ payload: z.any(), nested: z.object({ payload: z.any() }), resumeData: z.any().optional() }),
    );
    const data = [null, [], [1], { value: true }];
    const input = { payload: data, nested: { payload: data }, resumeData: data };
    expect(await compat['~standard'].validate(structuredClone(input))).toEqual({ value: input });
  });

  it('still validates null and converts dates', async () => {
    const validate = layer.processToCompatSchema(schema)['~standard'].validate;
    const input = { nullable: true, list: [{ note: null }], either: null, when: '2026-01-02T00:00:00.000Z' };

    expect(await validate(structuredClone(input))).toEqual({ value: { ...input, when: new Date(input.when) } });
    expect(await validate({ ...input, list: null, when: null })).toEqual({
      value: { ...input, list: null, when: null },
    });
  });
});
