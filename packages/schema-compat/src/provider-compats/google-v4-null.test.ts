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

  it('accepts null at every depth without OpenAPI keywords', () => {
    const ajv = new Ajv({ strict: false, validateFormats: false });
    for (const json of [
      standardSchemaToJSONSchema(layer.processToCompatSchema(schema), { io: 'input' }),
      layer.processToAISDKSchema(schema).jsonSchema,
    ]) {
      expect(JSON.stringify(json)).not.toContain('"nullable":true');
      const validate = ajv.compile(json);
      const input = { nullable: true, list: [{ note: null }], either: null, when: null };
      expect(validate(input)).toBe(true);
      expect(validate({ ...input, list: null })).toBe(true);
      expect(validate({ ...input, nullable: null })).toBe(false);
      expect(validate({ ...input, list: [{ note: 42 }] })).toBe(false);
    }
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
