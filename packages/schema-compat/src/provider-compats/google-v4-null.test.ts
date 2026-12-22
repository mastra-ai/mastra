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
        list: { type: ['array', 'null'], items: { properties: { note: { type: ['string', 'null'] } } } },
        either: { anyOf: [{ type: 'string' }, { type: 'number' }, { type: 'null' }] },
        when: { type: ['string', 'null'] },
      });
    }
  });

  it('lets null through a type set beside anyOf', () => {
    const target = z.union([z.object({ id: z.string() }), z.object({ url: z.string() })]).meta({ type: 'object' });
    const json = standardSchemaToJSONSchema(layer.processToCompatSchema(z.object({ target: target.nullable() })), {
      io: 'input',
    });

    expect(json.properties?.target).toMatchObject({
      type: ['object', 'null'],
      anyOf: [{ type: 'object' }, { type: 'object' }, { type: 'null' }],
    });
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
