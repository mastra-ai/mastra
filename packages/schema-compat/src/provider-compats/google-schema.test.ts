import type { JSONSchema7 } from 'json-schema';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { standardSchemaToJSONSchema, toStandardSchema } from '../standard-schema/standard-schema';
import { GoogleSchemaCompatLayer } from './google';

/**
 * Every row was sent live to Gemini (gemini-2.5-flash, gemini-3.5-flash, gemini-4-neon) through the AI SDK Google
 * provider v6 (OpenAPI `parameters`) and v7 (`parametersJsonSchema`), with and without strict (VALIDATED) mode.
 * SAME rows are accepted and followed as written, so the layer sends them unchanged. Every other row names the
 * failure its change prevents.
 */
const SAME = Symbol('same');

const layer = new GoogleSchemaCompatLayer({
  provider: 'google',
  modelId: 'gemini-3.5-flash',
  supportsStructuredOutputs: false,
});

/** What Mastra's own conversion produces for `schema`, before any Gemini rule. */
const asConverted = (schema: JSONSchema7) =>
  standardSchemaToJSONSchema(toStandardSchema(schema as any), { target: 'draft-07', io: 'input' }) as Record<
    string,
    any
  >;
const sent = (schema: JSONSchema7) => layer.processToJSONSchema(schema as any) as Record<string, any>;
const root = (v: JSONSchema7): JSONSchema7 => ({ type: 'object', properties: { v }, required: ['v'] });

type Row = { name: string; input: JSONSchema7; expected: typeof SAME | JSONSchema7 };

const rows: Row[] = [
  // Accepted and followed as written
  { name: 'string', input: { type: 'string' }, expected: SAME },
  { name: 'minLength (kept by the v6 conversion)', input: { type: 'string', minLength: 3 }, expected: SAME },
  { name: 'known format', input: { type: 'string', format: 'email' }, expected: SAME },
  { name: 'unknown format', input: { type: 'string', format: 'emoji' }, expected: SAME },
  { name: 'nullable anyOf', input: { anyOf: [{ type: 'string' }, { type: 'null' }] }, expected: SAME },
  { name: 'nullable type array', input: { type: ['string', 'null'] }, expected: SAME },
  { name: 'type array without type keywords', input: { type: ['string', 'number'] }, expected: SAME },
  { name: 'typeless', input: {}, expected: SAME },
  { name: 'null', input: { type: 'null' }, expected: SAME },
  { name: 'string enum', input: { type: 'string', enum: ['a', 'b'] }, expected: SAME },
  {
    name: 'closed object',
    input: { type: 'object', properties: { a: { type: 'string' } }, required: ['a'], additionalProperties: false },
    expected: SAME,
  },
  {
    name: 'anyOf of objects',
    input: {
      anyOf: [
        { type: 'object', properties: { a: { type: 'string' } } },
        { type: 'object', properties: { b: { type: 'number' } } },
      ],
    },
    expected: SAME,
  },
  {
    name: 'allOf with two entries (zod intersection)',
    input: {
      allOf: [
        { type: 'object', properties: { a: { type: 'string' } } },
        { type: 'object', properties: { b: { type: 'number' } } },
      ],
    },
    expected: SAME,
  },
  {
    name: 'title, default and description',
    input: { type: 'string', title: 'T', default: 'x', description: 'd' },
    expected: SAME,
  },
  { name: 'array with items', input: { type: 'array', items: { type: 'string' } }, expected: SAME },

  // Dropped by the v6 conversion or ignored by Gemini: described in words, keyword kept
  {
    name: 'pattern',
    input: { type: 'string', pattern: '^[a-z]+$' },
    expected: { type: 'string', pattern: '^[a-z]+$', description: 'Must match the regular expression ^[a-z]+$.' },
  },
  {
    name: 'maxLength',
    input: { type: 'string', maxLength: 5 },
    expected: { type: 'string', maxLength: 5, description: 'At most 5 characters.' },
  },
  {
    name: 'minimum and maximum',
    input: { type: 'number', minimum: 1, maximum: 10 },
    expected: { type: 'number', minimum: 1, maximum: 10, description: 'At least 1. At most 10.' },
  },
  {
    name: 'exclusive bounds',
    input: { type: 'number', exclusiveMinimum: 0, exclusiveMaximum: 100 },
    expected: {
      type: 'number',
      exclusiveMinimum: 0,
      exclusiveMaximum: 100,
      description: 'Greater than 0. Less than 100.',
    },
  },
  {
    name: 'multipleOf',
    input: { type: 'number', multipleOf: 5, description: 'Percent.' },
    expected: { type: 'number', multipleOf: 5, description: 'Percent. Must be a multiple of 5.' },
  },
  {
    name: 'safe-integer range from .int()',
    input: { type: 'integer', minimum: -Number.MAX_SAFE_INTEGER, maximum: Number.MAX_SAFE_INTEGER },
    expected: SAME,
  },
  {
    name: 'minItems and maxItems',
    input: { type: 'array', items: { type: 'string' }, minItems: 1, maxItems: 3 },
    expected: {
      type: 'array',
      items: { type: 'string' },
      minItems: 1,
      maxItems: 3,
      description: 'At least 1 items. At most 3 items.',
    },
  },
  {
    name: 'exact item count',
    input: { type: 'array', items: { type: 'string' }, minItems: 2, maxItems: 2 },
    expected: { type: 'array', items: { type: 'string' }, minItems: 2, maxItems: 2, description: 'Exactly 2 items.' },
  },
  // Gemini ignored these on both senders; in paired runs the description made every call valid.
  {
    name: 'record (values ignored in strict mode on v6)',
    input: { type: 'object', additionalProperties: { type: 'string' } },
    expected: {
      type: 'object',
      additionalProperties: { type: 'string' },
      description: 'Every value in this object must be a string.',
    },
  },
  {
    name: 'closed object without properties (Gemini adds properties)',
    input: { type: 'object', additionalProperties: false },
    expected: {
      type: 'object',
      additionalProperties: false,
      description: 'Must be an empty object: {}. Do not add any properties.',
    },
  },
  {
    name: 'patternProperties (ignored)',
    input: { type: 'object', patternProperties: { '^x': { type: 'string' } }, additionalProperties: false },
    expected: {
      type: 'object',
      patternProperties: { '^x': { type: 'string' } },
      additionalProperties: false,
      description: 'Every property name must match ^x, and its value must be a string. No other properties.',
    },
  },
  {
    name: 'propertyNames (ignored)',
    input: { type: 'object', propertyNames: { pattern: '^[a-z]+$' } },
    expected: {
      type: 'object',
      propertyNames: { pattern: '^[a-z]+$', description: 'Must match the regular expression ^[a-z]+$.' },
      description: 'Every property name must match ^[a-z]+$.',
    },
  },
  {
    name: 'if/then/else (ignored)',
    input: { type: 'string', if: { type: 'string', const: 'a' }, then: { minLength: 1 }, else: { maxLength: 5 } },
    expected: {
      type: 'string',
      if: { type: 'string', const: 'a', enum: ['a'] },
      then: { minLength: 1 },
      else: { maxLength: 5, description: 'At most 5 characters.' },
      description:
        'If the value matches {"type":"string","const":"a"}, it must also match {"minLength":1}; otherwise it must match {"maxLength":5}.',
    },
  },
  {
    name: 'duration format (ignored)',
    input: { type: 'string', format: 'duration' },
    expected: { type: 'string', format: 'duration', description: 'An ISO 8601 duration, for example P3DT4H.' },
  },
  {
    name: 'relative-json-pointer format (ignored)',
    input: { type: 'string', format: 'relative-json-pointer' },
    expected: {
      type: 'string',
      format: 'relative-json-pointer',
      description: 'A relative JSON Pointer, for example 0/foo or 1#.',
    },
  },
  {
    name: 'uniqueItems',
    input: { type: 'array', items: { type: 'string' }, uniqueItems: true },
    expected: { type: 'array', items: { type: 'string' }, uniqueItems: true, description: 'Items must be unique.' },
  },
  {
    name: 'contains',
    input: { type: 'array', items: { type: 'string' }, contains: { const: 'x' } } as JSONSchema7,
    expected: {
      type: 'array',
      items: { type: 'string' },
      contains: { const: 'x', enum: ['x'], type: 'string' },
      description: 'At least 1 item must match {"const":"x"}.',
    } as JSONSchema7,
  },

  // Rejected or not followed as written
  {
    name: 'tuple items list',
    input: { type: 'array', items: [{ type: 'number' }, { type: 'string' }], minItems: 2, maxItems: 2 } as JSONSchema7,
    expected: {
      type: 'array',
      items: { anyOf: [{ type: 'number' }, { type: 'string' }] },
      minItems: 2,
      maxItems: 2,
      description: 'Exactly 2 items.',
    },
  },
  {
    name: 'prefixItems without items',
    input: { type: 'array', prefixItems: [{ type: 'number' }] } as JSONSchema7,
    expected: {
      type: 'array',
      prefixItems: [{ type: 'number' }],
      items: { anyOf: [{ type: 'number' }] },
    } as JSONSchema7,
  },
  {
    name: 'prefixItems with items: false',
    input: { type: 'array', prefixItems: [{ type: 'string' }, { type: 'number' }], items: false } as JSONSchema7,
    expected: {
      type: 'array',
      prefixItems: [{ type: 'string' }, { type: 'number' }],
      items: { anyOf: [{ type: 'string' }, { type: 'number' }] },
    } as JSONSchema7,
  },
  { name: 'items: true', input: { type: 'array', items: true }, expected: SAME },
  {
    name: 'array without items',
    input: { type: 'array' },
    expected: {
      type: 'array',
      items: {},
    } as JSONSchema7,
  },
  {
    name: 'oneOf',
    input: { oneOf: [{ type: 'string' }, { type: 'number' }] },
    expected: { anyOf: [{ type: 'string' }, { type: 'number' }] },
  },
  {
    name: 'multi-type with items',
    input: { type: ['string', 'array'], items: { type: 'string' } },
    expected: { anyOf: [{ type: 'string' }, { type: 'array', items: { type: 'string' } }] },
  },
  {
    name: 'nullable multi-type with properties',
    input: {
      type: ['string', 'object', 'null'],
      properties: { a: { type: 'string' } },
      required: ['a'],
      additionalProperties: false,
    },
    expected: {
      anyOf: [
        { type: 'string' },
        { type: 'object', properties: { a: { type: 'string' } }, required: ['a'] },
        { type: 'null' },
      ],
    },
  },
  {
    name: 'string const',
    input: { type: 'string', const: 'fixed' },
    expected: { type: 'string', const: 'fixed', enum: ['fixed'] },
  },
  {
    name: 'numeric const',
    input: { type: 'number', const: 2 },
    expected: { type: 'number', description: 'Must be 2.' },
  },
  {
    name: 'numeric enum',
    input: { type: 'integer', enum: [1, 2, 3] },
    expected: { type: 'integer', description: 'Must be one of: 1, 2, 3.' },
  },
  {
    name: 'typeless mixed enum',
    input: { enum: ['a', 1] },
    expected: { type: ['string', 'integer'], description: 'Must be one of: "a", 1.' },
  },
  {
    name: 'empty-string enum value',
    input: { type: 'string', enum: ['', 'a'] },
    expected: { type: 'string', description: 'Must be one of: "", "a".' },
  },
  {
    name: 'array-valued enum',
    input: { type: 'array', items: { type: 'number' }, enum: [[1, 2]] },
    expected: { type: 'array', items: { type: 'number' }, description: 'Must be [1,2].' },
  },
  {
    name: 'string enum with null',
    input: { type: ['string', 'null'], enum: ['a', 'b', null], description: 'Pick.' },
    expected: { anyOf: [{ type: 'string', enum: ['a', 'b'], description: 'Pick.' }, { type: 'null' }] },
  },
  {
    // The v6 conversion collapses this anyOf into its string branch, and the branch's description replaces this one.
    name: 'described nullable anyOf',
    input: { anyOf: [{ type: 'string', description: 'inner' }, { type: 'null' }], description: 'outer' },
    expected: { anyOf: [{ type: 'string', description: 'outer inner' }, { type: 'null' }] },
  },
  {
    name: 'single-entry allOf',
    input: { allOf: [{ type: 'object', properties: { a: { type: 'string' } } }], description: 'd' },
    expected: { type: 'object', properties: { a: { type: 'string' } }, description: 'd' },
  },
];

describe('Gemini schema rules: keyword matrix', () => {
  for (const row of rows) {
    it(row.name, () => {
      const result = sent(root(row.input));
      const expected = row.expected === SAME ? asConverted(root(row.input)) : asConverted(root(row.expected));
      expect(result).toEqual(expected);
    });
  }
});

describe('Gemini schema rules: schema shape', () => {
  it.each([false, true])('points nested references at root definitions (recursive: %s)', recursive => {
    const ref = '#/properties/a~1b';
    const result = sent({
      type: 'object',
      properties: {
        'a/b': {
          type: 'object',
          properties: { id: { type: 'string' }, ...(recursive ? { child: { $ref: ref } } : {}) },
        },
        copy: { $ref: ref },
      },
    });
    const pointer = result.properties.copy.$ref;
    expect(pointer).toMatch(/^#\/definitions\/[^/]+$/);
    const target = result.definitions[pointer.split('/')[2]];
    expect(target.properties.id).toEqual({ type: 'string' });
    if (recursive) expect(target.properties.child.$ref).toBe(pointer);
  });

  it('normalizes generated array branches', () => {
    const value = sent(root({ type: ['string', 'array'], minItems: 1 })).properties.v;
    expect(value.anyOf[1]).toMatchObject({ type: 'array', items: {}, description: 'At least 1 items.' });
  });

  it('leaves unrestricted items open to all JSON values', () => {
    expect(sent(root({ type: 'array', items: false })).properties.v.items).toEqual({});
  });

  it('preserves literal references in schema data', () => {
    const literal = { $ref: '#' };
    const data = { type: 'object', default: literal, examples: [literal] } as const;
    expect(sent(root({ ...data, examples: [literal] })).definitions).toBeUndefined();
    const result = sent({
      type: 'object',
      properties: {
        child: literal,
        data: { ...data, examples: [literal] },
        value: { const: literal },
        choice: { enum: [literal] },
      },
    });
    expect(result.properties.data.default).toEqual(literal);
    expect(result.properties.data.examples).toEqual([literal]);
    expect(result.properties.value.description).toContain(JSON.stringify(literal));
    expect(result.properties.choice.description).toContain(JSON.stringify(literal));
  });

  it('retains conflicting parent and allOf validation fields', () => {
    const input: JSONSchema7 = {
      type: 'object',
      properties: { b: { type: 'number' } },
      allOf: [{ type: 'object', properties: { a: { type: 'string' } }, required: ['a'], additionalProperties: false }],
    };
    expect(sent(root(input))).toEqual(asConverted(root(input)));
  });

  it('describes each pattern only for matching property names', () => {
    const value = sent(
      root({
        type: 'object',
        patternProperties: { '^x': { type: 'string' }, '^y': { type: 'number' } },
        additionalProperties: false,
      }),
    ).properties.v;
    expect(value.description).toBe(
      'For names matching ^x, values must be a string. For names matching ^y, values must be a number. No other properties.',
    );
  });

  it('describes only additional properties when other keys have their own schemas', () => {
    const value = sent(
      root({
        type: 'object',
        properties: { count: { type: 'number' } },
        patternProperties: { '^x': { type: 'boolean' } },
        additionalProperties: { type: 'string' },
      }),
    ).properties.v;
    expect(value.description).toContain(
      'For names outside the declared properties and patterns, values must be a string.',
    );
  });

  it('merges a root union with a constructor property', () => {
    const result = sent({
      anyOf: [
        { type: 'object', properties: { constructor: { type: 'string' } } },
        { type: 'object', properties: { constructor: { type: 'number' } } },
      ],
    });
    expect(result.properties.constructor).toEqual({ anyOf: [{ type: 'string' }, { type: 'number' }] });
  });

  it.each(['definitions', '$defs'])('preserves caller definitions when redirecting recursive roots in %s', group => {
    const result = sent({
      type: 'object',
      [group]: { __root: { type: 'string' }, __root1: { type: 'number' } },
      properties: { label: { $ref: `#/${group}/__root` }, child: { $ref: '#' } },
    });
    expect(result[group].__root).toEqual({ type: 'string' });
    expect(result[group].__root1).toEqual({ type: 'number' });
    expect(result.properties.label.$ref).toBe(`#/${group}/__root`);
    const ref = result.properties.child.$ref;
    expect(ref).toMatch(new RegExp(`^#/${group.replace('$', '\\$')}/`));
    expect(result[group][ref.split('/')[2]].properties).toEqual(result.properties);
  });

  it('merges a root union of objects into one object', () => {
    const schema = z.discriminatedUnion('kind', [
      z.object({ kind: z.literal('circle'), r: z.number() }),
      z.object({ kind: z.literal('square'), side: z.number() }),
    ]);
    const result = sent(schema as any);
    expect(result.type).toBe('object');
    expect(result.anyOf).toBeUndefined();
    expect(result.oneOf).toBeUndefined();
    expect(Object.keys(result.properties).sort()).toEqual(['kind', 'r', 'side']);
    expect(result.required).toEqual(['kind']);
    expect(result.properties.kind.anyOf.map((branch: any) => branch.enum)).toEqual([['circle'], ['square']]);
  });

  it('types a root that has properties but no type', () => {
    expect(sent({ properties: { a: { type: 'string' } }, required: ['a'] } as JSONSchema7).type).toBe('object');
  });

  it('merges the allOf zod puts around a described $ref', () => {
    const Address = z.object({ street: z.string(), city: z.string() });
    const schema = z.object({ home: Address, work: Address.describe('Office address') });
    const result = sent(schema as any);
    expect(JSON.stringify(result)).not.toContain('allOf');
    const work = result.properties.work;
    expect(work.description).toBe('Office address');
    expect(work.$ref ?? work.type).toBeDefined();
  });

  it('sends a schema without rule-relevant keywords exactly as converted', () => {
    const schema = z.object({
      q: z.string().min(1),
      note: z.string().nullable(),
      tags: z.array(z.string()),
      when: z.iso.datetime(),
      data: z.any(),
      nested: z.object({ a: z.boolean() }).optional(),
      both: z.intersection(z.object({ a: z.string() }), z.object({ b: z.number() })),
    });
    expect(sent(schema as any)).toEqual(asConverted(schema as any));
  });

  it('sends no Mastra markers, and still reads dates', async () => {
    const schema = z.object({ when: z.date() });
    expect(JSON.stringify(sent(schema as any))).not.toContain('x-date');
    expect(JSON.stringify(layer.processToAISDKSchema(schema).jsonSchema)).not.toContain('x-date');
    const compat = layer.processToCompatSchema(schema);
    const result = await compat['~standard'].validate({ when: '2026-01-02T03:04:05.000Z' });
    expect(result).toEqual({ value: { when: new Date('2026-01-02T03:04:05.000Z') } });
  });

  it('reads dates from both sides of a described intersection', async () => {
    const schema = z.intersection(z.object({ when: z.date() }).describe('Start'), z.object({ end: z.date() }));
    const input = { when: '2024-01-01', end: '2024-01-02' };
    const value = { when: new Date(input.when), end: new Date(input.end) };
    expect(await layer.processToCompatSchema(schema)['~standard'].validate({ ...input })).toEqual({ value });
    expect(layer.processToAISDKSchema(schema).validate?.({ ...input })).toEqual({ success: true, value });
  });

  it('reads dates and optional fields in later object and array union branches', async () => {
    const schema = z.object({
      event: z.union([z.string(), z.object({ when: z.date(), note: z.string().optional() })]),
      dates: z.union([z.string(), z.array(z.date())]),
    });
    const when = '2026-01-02T03:04:05.000Z';
    const input = { event: { when, note: null }, dates: [when] };
    const value = { event: { when: new Date(when) }, dates: [new Date(when)] };
    expect(await layer.processToCompatSchema(schema)['~standard'].validate(structuredClone(input))).toEqual({ value });
    expect(layer.processToAISDKSchema(schema).validate?.(structuredClone(input))).toEqual({ success: true, value });
  });

  it('reads null as left out for an optional field, and keeps null for a nullable one', async () => {
    const schema = z.object({
      q: z.string(),
      note: z.string().optional(),
      maybe: z.string().nullable(),
      inner: z.object({ tag: z.string().optional() }).optional(),
    });
    const value = { q: 'x', note: null, maybe: null, inner: { tag: null } };
    expect(await layer.processToCompatSchema(schema)['~standard'].validate(structuredClone(value))).toEqual({
      value: { q: 'x', maybe: null, inner: {} },
    });
    expect(layer.processToAISDKSchema(schema).validate?.(structuredClone(value))).toEqual({
      success: true,
      value: { q: 'x', maybe: null, inner: {} },
    });
    const missing = await layer.processToCompatSchema(schema)['~standard'].validate({ q: null, maybe: null });
    expect('issues' in missing && missing.issues?.map(issue => issue.path)).toEqual([['q']]);
  });

  it('still validates arguments against the original schema', async () => {
    const schema = z.object({
      n: z.number().gt(0).lt(100).multipleOf(5),
      level: z.union([z.literal(1), z.literal(2)]),
    });
    const compat = layer.processToCompatSchema(schema);
    expect(await compat['~standard'].validate({ n: 50, level: 2 })).toEqual({ value: { n: 50, level: 2 } });
    const bad = await compat['~standard'].validate({ n: 100, level: 3 });
    expect('issues' in bad && bad.issues?.length).toBe(2);
  });
});

it('inlines named references for Google v1 without changing current providers', () => {
  const model = {
    provider: 'google',
    modelId: 'gemini-2.5-flash',
    supportsStructuredOutputs: false,
    specificationVersion: 'v1',
  };
  const ref = { $ref: '#/definitions/Category' };
  const schema: JSONSchema7 = {
    type: 'object',
    properties: { category: ref },
    definitions: {
      Category: { type: 'object', properties: { name: { type: 'string' }, children: { type: 'array', items: ref } } },
    },
  };
  expect(sent(schema).properties.category).toEqual(ref);
  const legacy = new GoogleSchemaCompatLayer(model).processToJSONSchema(toStandardSchema(schema));
  expect(legacy.properties?.category).toEqual({
    additionalProperties: false,
    type: 'object',
    properties: { name: { type: 'string' }, children: { type: 'array', items: { type: 'object' } } },
  });
});

it('keeps explicit null in the matching Gemini object branch', async () => {
  const schema = z.object({
    action: z.discriminatedUnion('kind', [
      z.object({ kind: z.literal('a'), note: z.string().optional() }),
      z.object({ kind: z.literal('b'), note: z.string().nullable() }),
    ]),
  });
  const result = await layer.processToCompatSchema(schema)['~standard'].validate({ action: { kind: 'b', note: null } });
  expect(result).toEqual({ value: { action: { kind: 'b', note: null } } });
});

it('expands independent legacy Google references and cuts only the open cycle', () => {
  const legacy = new GoogleSchemaCompatLayer({ ...layer.getModel(), specificationVersion: 'v1' });
  const category = { $ref: '#/definitions/Category' };
  const count = { $ref: '#/definitions/Count' };
  const schema: JSONSchema7 = {
    type: 'object',
    properties: { first: category, second: category },
    definitions: {
      Category: { type: 'object', properties: { count, detail: { $ref: '#/definitions/Detail' } } },
      Detail: { type: 'object', properties: { count, parent: category } },
      Count: { type: 'number' },
    },
  };
  const wire = legacy.processToJSONSchema(toStandardSchema(schema));
  for (const field of ['first', 'second'])
    expect(wire.properties?.[field]).toMatchObject({
      properties: {
        count: { type: 'number' },
        detail: { properties: { count: { type: 'number' }, parent: { type: 'object' } } },
      },
    });
});

it('checks nullability across recursive Gemini unions without revisiting the same definition', async () => {
  const original = z.object({ maybe: z.string().nullable().optional(), label: z.string().optional() });
  const input = () => ({
    type: 'object',
    properties: { maybe: { $ref: '#/definitions/Maybe' }, label: { $ref: '#/definitions/Label' } },
    definitions: {
      Maybe: { anyOf: [{ $ref: '#/definitions/Maybe' }, { type: 'null' }, { type: 'string' }] },
      Label: { anyOf: [{ $ref: '#/definitions/Label' }, { type: 'string' }] },
    },
  });
  const schema = { '~standard': { ...original['~standard'], jsonSchema: { input, output: input } } };
  const result = await layer.processToCompatSchema(schema)['~standard'].validate({ maybe: null, label: null });
  expect(result).toEqual({ value: { maybe: null } });
});

it('round-trips seeded recursive schemas with unions, intersections, optional fields and dates', async () => {
  const legacy = new GoogleSchemaCompatLayer({ ...layer.getModel(), specificationVersion: 'v1' });
  let seed = 74107;
  const next = () => (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0);
  for (let i = 0; i < 24; i++) {
    const key = `count${next() % 97}`;
    const when = new Date(1700000000000 + next());
    const leaf = z.object({ [key]: z.number() }).meta({ id: `Leaf${i}` });
    const node = z
      .object({
        leaf,
        get next() {
          return node.optional();
        },
      })
      .meta({ id: `Node${i}` });
    const dates = z.intersection(z.object({ when: z.date() }), z.object({ tag: z.string().nullable() }));
    const variant = z.object({ kind: z.literal('node'), node });
    const alt = z.object({ kind: z.literal('leaf'), leaf });
    const schema = z.object({
      dates,
      choice: z.discriminatedUnion('kind', i % 2 ? [alt, variant] : [variant, alt]),
      note: z.string().optional(),
    });
    let data: z.infer<typeof node> = { leaf: { [key]: next() % 100 } };
    for (let n = next() % 4; n > 0; n--) data = { leaf: { [key]: n }, next: data };
    const expected = {
      dates: { when, tag: i % 3 ? null : 'ok' },
      choice: { kind: 'node', node: data },
      ...(i % 2 ? { note: 'here' } : {}),
    };
    for (const provider of [legacy, layer]) {
      const wire = provider.processToJSONSchema(schema);
      if (provider === legacy) expect(wire).toMatchObject({ properties: { choice: { anyOf: expect.any(Array) } } });
      if (provider === legacy)
        expect(wire).toHaveProperty(
          [
            'properties',
            'choice',
            'anyOf',
            String(i % 2),
            'properties',
            'node',
            'properties',
            'leaf',
            'properties',
            key,
            'type',
          ],
          'number',
        );
      const compat = provider.processToCompatSchema(schema);
      const result = await compat['~standard'].validate(JSON.parse(JSON.stringify(expected)));
      expect(result).toEqual({ value: schema.parse(expected) });
    }
  }
});

it('bounds legacy Google expansion of layered shared definitions', () => {
  const legacy = new GoogleSchemaCompatLayer({ ...layer.getModel(), specificationVersion: 'v1' });
  const ref = (index: number) => ({ $ref: `#/definitions/T${index}` });
  const definitions: Record<string, JSONSchema7> = { T12: { type: 'number' } };
  for (let i = 0; i < 12; i++)
    definitions[`T${i}`] = { type: 'object', properties: { left: ref(i + 1), right: ref(i + 1) } };
  const schema: JSONSchema7 = { type: 'object', properties: { tree: ref(0) }, definitions };
  const wire = legacy.processToJSONSchema(toStandardSchema(schema));
  expect(JSON.stringify(wire).length).toBeLessThan(262144);
  expect(wire).toHaveProperty(
    ['properties', 'tree', ...Array(12).fill(['properties', 'left']).flat(), 'type'],
    'number',
  );
  expect(JSON.stringify(wire)).toContain('"right":{"type":"object"}');
});
