import type { JSONSchema7 } from 'json-schema';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { standardSchemaToJSONSchema, toStandardSchema } from '../standard-schema/standard-schema';
import { OpenAISchemaCompatLayer } from './openai';
import { OpenAISchemaLimitError, toOpenAIJSONSchema } from './openai-schema';

// Every row was sent live to OpenAI (Chat Completions and Responses; gpt-4.1-mini, gpt-5.4-mini, gpt-6-luna) with and
// without strict mode. A row keeps a keyword unchanged when OpenAI accepted it, and changes it only when OpenAI
// rejected it. `SAME` means the property is sent exactly as written.
const SAME = Symbol('same');
type Expected = JSONSchema7 | boolean | typeof SAME;

const layer = (strict: boolean, modelId = 'gpt-6-luna', provider = 'openai.responses') =>
  new OpenAISchemaCompatLayer({ provider, modelId, supportsStructuredOutputs: false }, { strict });

it.each([true, false])('preserves explicit nulls and only clears omission sentinels (strict: %s)', async strict => {
  const schema = z.object({
    a: z.string().nullish(),
    b: z.string().nullable(),
    c: z.string().optional(),
    d: z.union([z.number(), z.null()]).optional(),
    e: z.any().optional(),
  });
  const input = { a: null, b: null, c: null, d: null, e: null };
  const expected = { ...input, c: undefined };
  const compat = layer(strict).processToCompatSchema(schema);
  expect(await compat['~standard'].validate({ ...input })).toEqual({ value: expected });
  const ai = layer(strict).processToAISDKSchema(schema);
  expect(await ai.validate!({ ...input })).toEqual({ success: true, value: expected });
});

it.each([true, false])('checks nullability behind local references (strict: %s)', async strict => {
  const schema = {
    type: 'object',
    properties: { a: { $ref: '#/definitions/maybe' }, b: { $ref: '#/definitions/text' } },
    definitions: { maybe: { anyOf: [{ $ref: '#/definitions/text' }, { type: 'null' }] }, text: { type: 'string' } },
  } as JSONSchema7;
  const compat = layer(strict).processToCompatSchema(schema);
  expect(await compat['~standard'].validate({ a: null, b: null })).toEqual({ value: { a: null, b: undefined } });
});

it('charges enum checks to the same nullability budget as optional fields', () => {
  const convert = (size: number) =>
    toOpenAIJSONSchema(
      {
        type: 'object',
        properties: { label: { type: 'string' }, choice: { enum: Array.from({ length: size }, (_, i) => i) } },
      },
      { strict: false },
    );
  // Two optional fields leave 9,998 checks for the enum values.
  expect(() => convert(9999)).toThrow(OpenAISchemaLimitError);
  expect(convert(9998)).toHaveProperty('x-optional', ['label', 'choice']);
});

it('shares the nullability budget across fields using the same recursive definition', () => {
  const field = { $ref: '#/definitions/value' };
  const convert = (count: number) =>
    toOpenAIJSONSchema(
      {
        type: 'object',
        properties: Object.fromEntries(Array.from({ length: count }, (_, i) => [`field${i}`, field])),
        definitions: { value: { anyOf: [field, { type: 'null' }] } },
      },
      { strict: true },
    );
  // Each field visits the reference, definition, back edge and null branch.
  expect(() => convert(2501)).toThrow(OpenAISchemaLimitError);
  expect(convert(2500)).toHaveProperty('x-optional', []);
});

it('reports a schema limit for deep reference chains when checking optional fields', () => {
  const definitions: Record<string, JSONSchema7> = { end: { type: 'string' } };
  let field = { $ref: '#/definitions/end' };
  for (let i = 0; i < 5000; i++) {
    definitions[`field${i}`] = field;
    field = { $ref: `#/definitions/field${i}` };
  }
  const schema: JSONSchema7 = { type: 'object', properties: { field }, definitions };
  expect(() => toOpenAIJSONSchema(schema, { strict: true })).toThrow(OpenAISchemaLimitError);
});

it.each([true, false])('preserves explicit nulls through mutually recursive definitions (strict: %s)', strict => {
  const a = { $ref: '#/definitions/a' };
  const b = { $ref: '#/definitions/b' };
  const schema: JSONSchema7 = {
    type: 'object',
    properties: { first: b, second: a, label: { type: 'string' } },
    definitions: { a: { anyOf: [b] }, b: { anyOf: [a, { type: 'null' }] } },
  };
  expect(toOpenAIJSONSchema(schema, { strict })).toHaveProperty('x-optional', ['label']);
});

it('reuses shared definitions when checking optional oneOf fields for null', () => {
  let reads = 0;
  const definitions: Record<string, JSONSchema7> = {
    text: {
      get type() {
        reads++;
        return 'string' as const;
      },
    },
    end: { type: 'null' },
  };
  let shared = { $ref: '#/definitions/end' };
  for (let i = 0; i < 30; i++) {
    definitions[`choice${i}`] = { oneOf: [shared, { $ref: '#/definitions/text' }] };
    shared = { $ref: `#/definitions/choice${i}` };
  }
  const result = toOpenAIJSONSchema(
    { type: 'object', definitions, properties: { a: shared, b: shared } },
    { strict: true },
  );
  expect(result).not.toHaveProperty('x-optional', expect.arrayContaining(['a']));
  // Count source reads instead of relying on machine-dependent wall time.
  expect(reads).toBeLessThan(10);
});

// What Mastra sends for a schema when no compat layer applies.
const asConverted = (schema: unknown) =>
  standardSchemaToJSONSchema(toStandardSchema(schema as any), { target: 'draft-07', io: 'input' }) as any;

const rootFor = (prop: JSONSchema7 | boolean) =>
  ({ type: 'object', properties: { v: prop }, required: ['v'], additionalProperties: false }) as JSONSchema7;

function sentProperty(prop: JSONSchema7 | boolean, strict: boolean, modelId?: string) {
  return (layer(strict, modelId).processToJSONSchema(rootFor(prop) as any) as any).properties.v;
}

/** Root-level output without the `$schema` marker the conversion adds. */
function sentRoot(schema: unknown, strict: boolean) {
  const { $schema: _, ...rest } = layer(strict).processToJSONSchema(schema as any) as any;
  return rest;
}

const S: JSONSchema7 = { type: 'string' };
const closed = (properties: Record<string, JSONSchema7>, extra: JSONSchema7 = {}): JSONSchema7 => ({
  type: 'object',
  properties,
  required: Object.keys(properties),
  additionalProperties: false,
  ...extra,
});

const matrix: Array<{ keyword: string; input: JSONSchema7 | boolean; strict: Expected; nonStrict: Expected }> = [
  // strings
  { keyword: 'minLength', input: { type: 'string', minLength: 3 }, strict: SAME, nonStrict: SAME },
  { keyword: 'maxLength', input: { type: 'string', maxLength: 20 }, strict: SAME, nonStrict: SAME },
  { keyword: 'pattern', input: { type: 'string', pattern: '^[a-z]+$' }, strict: SAME, nonStrict: SAME },
  { keyword: 'pattern \\p{...}', input: { type: 'string', pattern: '^\\p{L}+$' }, strict: S, nonStrict: S },
  { keyword: 'pattern \\u{...}', input: { type: 'string', pattern: '^\\u{1F600}$' }, strict: S, nonStrict: S },
  { keyword: 'pattern (?<name>)', input: { type: 'string', pattern: '^(?<y>\\d{4})$' }, strict: S, nonStrict: S },
  { keyword: 'pattern \\k<name>', input: { type: 'string', pattern: '^(?P<y>a)\\k<y>$' }, strict: S, nonStrict: S },
  {
    keyword: 'pattern (?P<name>)',
    input: { type: 'string', pattern: '^(?P<y>\\d{4})$' },
    strict: SAME,
    nonStrict: SAME,
  },
  { keyword: 'pattern lookahead', input: { type: 'string', pattern: '^(?!x)[a-z]+$' }, strict: S, nonStrict: SAME },
  { keyword: 'pattern lookbehind', input: { type: 'string', pattern: '(?<=a)b' }, strict: S, nonStrict: SAME },
  { keyword: 'pattern \\b', input: { type: 'string', pattern: '\\bfoo\\b' }, strict: S, nonStrict: SAME },
  { keyword: 'pattern backreference', input: { type: 'string', pattern: '^(a)\\1$' }, strict: S, nonStrict: SAME },
  { keyword: 'pattern escaped \\\\b', input: { type: 'string', pattern: '^a\\\\b$' }, strict: SAME, nonStrict: SAME },
  { keyword: 'pattern [\\b]', input: { type: 'string', pattern: '^[\\b]$' }, strict: SAME, nonStrict: SAME },
  ...(['date-time', 'time', 'date', 'duration', 'email', 'hostname', 'ipv4', 'ipv6', 'uuid'] as const).map(format => ({
    keyword: `format ${format}`,
    input: { type: 'string', format } as JSONSchema7,
    strict: SAME as Expected,
    nonStrict: SAME as Expected,
  })),
  ...(['uri', 'emoji', 'regex', 'cuid', 'base64', 'e164', 'jwt', 'not-a-format'] as const).map(format => ({
    keyword: `format ${format}`,
    input: { type: 'string', format } as JSONSchema7,
    strict: S as Expected,
    nonStrict: SAME as Expected,
  })),
  { keyword: 'contentEncoding', input: { type: 'string', contentEncoding: 'base64' }, strict: SAME, nonStrict: SAME },
  // numbers
  { keyword: 'minimum', input: { type: 'number', minimum: 1 }, strict: SAME, nonStrict: SAME },
  { keyword: 'maximum', input: { type: 'number', maximum: 10 }, strict: SAME, nonStrict: SAME },
  { keyword: 'exclusiveMinimum', input: { type: 'number', exclusiveMinimum: 0 }, strict: SAME, nonStrict: SAME },
  { keyword: 'exclusiveMaximum', input: { type: 'number', exclusiveMaximum: 100 }, strict: SAME, nonStrict: SAME },
  { keyword: 'multipleOf', input: { type: 'number', multipleOf: 5 }, strict: SAME, nonStrict: SAME },
  { keyword: 'integer format int32', input: { type: 'integer', format: 'int32' }, strict: SAME, nonStrict: SAME },
  // arrays
  { keyword: 'minItems', input: { type: 'array', items: S, minItems: 1 }, strict: SAME, nonStrict: SAME },
  { keyword: 'maxItems', input: { type: 'array', items: S, maxItems: 3 }, strict: SAME, nonStrict: SAME },
  {
    keyword: 'uniqueItems',
    input: { type: 'array', items: S, uniqueItems: true },
    strict: { type: 'array', items: S },
    nonStrict: SAME,
  },
  {
    keyword: 'contains',
    input: { type: 'array', items: S, contains: { const: 'x' }, minContains: 1 },
    strict: { type: 'array', items: S },
    nonStrict: SAME,
  },
  {
    keyword: 'tuple items',
    input: { type: 'array', items: [S, { type: 'number' }], additionalItems: false },
    strict: { type: 'array', items: { anyOf: [S, { type: 'number' }] } },
    nonStrict: SAME,
  },
  {
    keyword: 'missing items',
    input: { type: 'array' },
    strict: { type: 'array', items: { type: ['string', 'number', 'boolean', 'null'] } },
    nonStrict: SAME,
  },
  // objects
  {
    keyword: 'additionalProperties schema',
    input: { type: 'object', additionalProperties: S },
    // A map is sent as key/value entries; closing it would leave the model no key to send.
    strict: {
      type: 'array',
      items: {
        type: 'object',
        properties: { key: S, value: S },
        required: ['key', 'value'],
        additionalProperties: false,
      },
    } as JSONSchema7,
    nonStrict: SAME,
  },
  {
    keyword: 'additionalProperties missing',
    input: { type: 'object', properties: { a: S }, required: ['a'] },
    strict: closed({ a: S }),
    nonStrict: SAME,
  },
  {
    keyword: 'optional property',
    input: { type: 'object', properties: { a: S, b: S }, required: ['a'], additionalProperties: false },
    strict: {
      type: 'object',
      properties: { a: S, b: { type: ['string', 'null'] } },
      required: ['a', 'b'],
      additionalProperties: false,
    } as JSONSchema7,
    nonStrict: SAME,
  },
  {
    keyword: 'patternProperties',
    input: closed({ a: S }, { patternProperties: { '^x': S } }),
    strict: SAME,
    nonStrict: SAME,
  },
  {
    keyword: 'minProperties',
    input: closed({ a: S }, { minProperties: 1 }),
    strict: closed({ a: S }),
    nonStrict: SAME,
  },
  {
    keyword: 'maxProperties',
    input: closed({ a: S }, { maxProperties: 3 }),
    strict: closed({ a: S }),
    nonStrict: SAME,
  },
  {
    keyword: 'propertyNames',
    input: { type: 'object', propertyNames: { pattern: '^[a-z]+$' }, additionalProperties: S },
    strict: {
      type: 'array',
      items: {
        type: 'object',
        properties: { key: { type: 'string', pattern: '^[a-z]+$' }, value: S },
        required: ['key', 'value'],
        additionalProperties: false,
      },
    } as JSONSchema7,
    nonStrict: SAME,
  },
  {
    keyword: 'dependentRequired',
    input: closed({ a: S, b: S }, { dependentRequired: { a: ['b'] } } as JSONSchema7),
    strict: closed({ a: S, b: S }),
    nonStrict: SAME,
  },
  {
    keyword: 'dependentSchemas',
    input: closed({ a: S, b: S }, { dependentSchemas: { a: { required: ['b'] } } } as JSONSchema7),
    strict: closed({ a: S, b: S }),
    nonStrict: SAME,
  },
  {
    keyword: 'dependencies',
    input: closed({ a: S, b: S }, { dependencies: { a: ['b'] } }),
    strict: closed({ a: S, b: S }),
    nonStrict: SAME,
  },
  // composition
  { keyword: 'anyOf', input: { anyOf: [S, { type: 'number' }] }, strict: SAME, nonStrict: SAME },
  {
    keyword: 'oneOf',
    input: { oneOf: [S, { type: 'number' }] },
    strict: { anyOf: [S, { type: 'number' }] },
    nonStrict: SAME,
  },
  { keyword: 'allOf', input: { allOf: [closed({ a: S })] }, strict: closed({ a: S }), nonStrict: SAME },
  { keyword: 'not', input: { type: 'string', not: { const: 'x' } }, strict: S, nonStrict: SAME },
  {
    keyword: 'if/then/else',
    input: { type: 'string', if: { const: 'a' }, then: { minLength: 1 }, else: { maxLength: 5 } },
    strict: S,
    nonStrict: SAME,
  },
  { keyword: 'enum', input: { type: 'string', enum: ['a', 'b'] }, strict: SAME, nonStrict: SAME },
  { keyword: 'const', input: { type: 'string', const: 'a' }, strict: SAME, nonStrict: SAME },
  { keyword: 'const without type', input: { const: 'a' }, strict: { const: 'a', type: 'string' }, nonStrict: SAME },
  {
    keyword: 'object enum value',
    input: closed({ first: { type: 'number' } }, { enum: [{ first: 1 }] }),
    strict: closed({ first: { type: 'number' } }),
    nonStrict: closed({ first: { type: 'number' } }),
  },
  { keyword: 'type array', input: { type: ['string', 'number'] }, strict: SAME, nonStrict: SAME },
  { keyword: 'no type', input: {}, strict: true, nonStrict: SAME },
  { keyword: 'true', input: true, strict: SAME, nonStrict: SAME },
  { keyword: 'null', input: { type: 'null' }, strict: SAME, nonStrict: SAME },
  // annotations
  { keyword: 'default', input: { type: 'string', default: 'x' }, strict: SAME, nonStrict: SAME },
  {
    keyword: 'title/description/examples',
    input: { type: 'string', title: 'T', description: 'd', examples: ['x'] },
    strict: SAME,
    nonStrict: SAME,
  },
  {
    keyword: 'x- extension',
    input: { type: 'string', 'x-custom': 'note' } as JSONSchema7,
    strict: SAME,
    nonStrict: SAME,
  },
];

describe('OpenAI schema rules: keyword matrix', () => {
  for (const mode of ['strict', 'nonStrict'] as const) {
    it.each(matrix)(`${mode}: $keyword`, row => {
      const expected = row[mode] === SAME ? asConverted(rootFor(structuredClone(row.input))).properties.v : row[mode];
      const sent = sentProperty(structuredClone(row.input), mode === 'strict');
      // A removed keyword leaves a note in the description; the notes have their own tests below.
      if (row[mode] !== SAME && typeof sent === 'object' && !(row.input as JSONSchema7).description) {
        delete sent.description;
      }
      expect(sent).toEqual(expected);
    });
  }

  it('sends a $ref without sibling keywords in strict mode', () => {
    const root = {
      type: 'object',
      properties: { v: { $ref: '#/$defs/x', description: 'd' } },
      required: ['v'],
      additionalProperties: false,
      $defs: { x: closed({ a: S }) },
    };
    expect((layer(true).processToJSONSchema(structuredClone(root) as any) as any).properties.v).toEqual({
      $ref: '#/$defs/x',
    });
    expect(layer(false).processToJSONSchema(structuredClone(root) as any)).toEqual(asConverted(root));
  });

  it('makes an optional $ref nullable with anyOf in strict mode', () => {
    const root = {
      type: 'object',
      properties: { v: { $ref: '#/$defs/x' } },
      required: [],
      additionalProperties: false,
      $defs: { x: closed({ a: S }) },
    };
    expect((layer(true).processToJSONSchema(root as any) as any).properties.v).toEqual({
      anyOf: [{ $ref: '#/$defs/x' }, { type: 'null' }],
    });
  });

  it('lets an optional enum, const or union accept null in strict mode', () => {
    const root = {
      type: 'object',
      properties: {
        e: { type: 'string', enum: ['a', 'b'] },
        c: { type: 'string', const: 'a' },
        u: { anyOf: [S, { type: 'number' }], enum: ['a', 1] },
      },
      additionalProperties: false,
    };
    const sent = (layer(true).processToJSONSchema(root as any) as any).properties;
    expect(sent.e).toEqual({ type: ['string', 'null'], enum: ['a', 'b', null] });
    expect(sent.c).toEqual({ type: ['string', 'null'], enum: ['a', null] });
    expect(sent.u).toEqual({ anyOf: [S, { type: 'number' }, { type: 'null' }], enum: ['a', 1, null] });
  });

  it('turns a root union of objects into one object, in both modes', () => {
    const root = {
      oneOf: [
        closed({ kind: { type: 'string', const: 'a' }, a: S }),
        closed({ kind: { type: 'string', const: 'b' }, b: { type: 'number' } }),
      ],
    };
    expect(sentRoot(structuredClone(root), false)).toEqual({
      type: 'object',
      properties: {
        kind: {
          anyOf: [
            { type: 'string', const: 'a' },
            { type: 'string', const: 'b' },
          ],
        },
        a: S,
        b: { type: 'number' },
      },
      required: ['kind'],
      additionalProperties: false,
    });
    expect(sentRoot(structuredClone(root), true)).toEqual({
      type: 'object',
      properties: {
        kind: {
          anyOf: [
            { type: 'string', const: 'a' },
            { type: 'string', const: 'b' },
          ],
        },
        a: { type: ['string', 'null'] },
        b: { type: ['number', 'null'] },
      },
      required: ['kind', 'a', 'b'],
      additionalProperties: false,
    });
  });

  it('removes length, range, pattern and format keywords for fine-tuned models in strict mode only', () => {
    const prop = { type: 'string', minLength: 1, maxLength: 5, pattern: '^a', format: 'email' } as JSONSchema7;
    expect(sentProperty(structuredClone(prop), true, 'ft:gpt-4.1-mini:acme::abc123')).toEqual({
      ...S,
      description: 'At least 1 character long. At most 5 characters long. Must be a valid email.',
    });
    expect(sentProperty(structuredClone(prop), false, 'ft:gpt-4.1-mini:acme::abc123')).toEqual(prop);
    const num = { type: 'number', minimum: 1, maximum: 5, multipleOf: 1 } as JSONSchema7;
    expect(sentProperty(structuredClone(num), true, 'ft:gpt-4.1-mini:acme::abc123')).toEqual({ type: 'number' });
    const arr = { type: 'array', items: S, minItems: 1, maxItems: 3 } as JSONSchema7;
    expect(sentProperty(structuredClone(arr), true, 'ft:gpt-4.1-mini:acme::abc123')).toEqual({
      type: 'array',
      items: S,
      description: 'At least 1 item.',
    });
  });
});

describe('OpenAI schema rules: unchanged schemas', () => {
  const compliant = z.object({
    query: z.string().min(1).max(200).describe('What to search for'),
    page: z.number().int().min(1).max(50),
    when: z.string().datetime(),
    email: z.string().email().optional(),
    tags: z.array(z.string()).max(5),
    mode: z.enum(['fast', 'slow']),
    nested: z.object({ a: z.boolean() }),
  });

  it('sends a schema without strict mode exactly as written', () => {
    const written = z.object({ query: z.string(), limit: z.number().min(1).optional(), label: z.string().url() });
    const baseline = asConverted(written);
    expect(layer(false).processToJSONSchema(written)).toEqual(baseline);
  });

  it('sends a strict-compliant schema exactly as written in strict mode', () => {
    const strictCompliant = z
      .object({
        query: z.string().min(1).max(200),
        page: z.number().int().min(1).max(50),
        when: z.string().datetime(),
        tags: z.array(z.string()).max(5),
        mode: z.enum(['fast', 'slow']),
        maybe: z.string().nullable(),
        nested: z.object({ a: z.boolean() }).strict(),
      })
      .strict();
    const baseline = asConverted(strictCompliant);
    expect(layer(true).processToJSONSchema(strictCompliant)).toEqual(baseline);
  });

  it('changes only optional fields when a Zod schema is otherwise strict-compliant', () => {
    const sent = layer(true).processToJSONSchema(compliant) as any;
    const baseline = asConverted(compliant);
    expect(sent.properties.query).toEqual(baseline.properties.query);
    expect(sent.properties.page).toEqual(baseline.properties.page);
    expect(sent.properties.when).toEqual(baseline.properties.when);
    expect(sent.properties.email).toEqual({ ...baseline.properties.email, type: ['string', 'null'] });
    expect(sent.required).toEqual(Object.keys(baseline.properties));
    expect(JSON.stringify(sent)).not.toContain('x-optional');
  });
});

describe('OpenAI schema rules: validation still checks the original schema', () => {
  it('sends no Mastra markers, and still reads dates and left-out optional fields', async () => {
    const schema = z.object({ when: z.date(), note: z.string().optional() });
    for (const strict of [true, false]) {
      const sent = JSON.stringify(layer(strict).processToJSONSchema(schema));
      expect(sent).not.toContain('x-date');
      expect(sent).not.toContain('x-optional');

      const aiSdkSchema = layer(strict).processToAISDKSchema(schema) as any;
      expect(JSON.stringify(aiSdkSchema.jsonSchema)).not.toContain('x-date');
      const parsed = await aiSdkSchema.validate({ when: '2026-01-02T03:04:05.000Z', note: null });
      expect(parsed).toEqual({ success: true, value: { when: new Date('2026-01-02T03:04:05.000Z'), note: undefined } });
    }
  });

  it('reads null as left out for an optional field at any depth of a recursive schema without strict mode', async () => {
    type Node = { name: string; note?: string; child?: Node };
    const node: z.ZodType<Node> = z.lazy(() =>
      z.object({ name: z.string(), note: z.string().optional(), child: node.optional() }),
    );
    const compat = layer(false).processToCompatSchema(z.object({ root: node }));
    const result = await compat['~standard'].validate({
      root: { name: 'a', note: null, child: { name: 'b', note: null, child: { name: 'c', note: null, child: null } } },
    });
    expect(result).toEqual({
      value: {
        root: {
          name: 'a',
          note: undefined,
          child: { name: 'b', note: undefined, child: { name: 'c', note: undefined, child: undefined } },
        },
      },
    });
  });

  it('merges omission markers from disjoint allOf branches without losing required or nullable values', async () => {
    const schema = {
      type: 'object',
      allOf: [
        { type: 'object', properties: { left: S, keep: { type: ['string', 'null'] }, id: S } },
        { type: 'object', properties: { right: S }, required: ['id'] },
      ],
    } as JSONSchema7;
    const compat = layer(true).processToCompatSchema(schema);
    expect(sentRoot(schema, true).properties.id).toEqual(S);
    expect(await compat['~standard'].validate({ left: null, right: null, keep: null, id: '1' })).toEqual({
      value: { left: undefined, right: undefined, keep: null, id: '1' },
    });
    expect(
      (await compat['~standard'].validate({ left: null, right: null, keep: null, id: null })).issues,
    ).toBeDefined();
  });

  it('reads null as left out for an optional field next to a single-entry allOf without strict mode', async () => {
    const schema = {
      type: 'object',
      properties: {
        item: {
          type: 'object',
          allOf: [{ $ref: '#/$defs/base' }],
          properties: { label: { type: 'string' } },
        },
      },
      required: ['item'],
      $defs: {
        base: { type: 'object', properties: { id: { type: 'string' }, note: { type: 'string' } }, required: ['id'] },
      },
    } as JSONSchema7;
    const compat = layer(false).processToCompatSchema(schema);
    const result = await compat['~standard'].validate({ item: { id: 'a', note: null, label: null } });
    expect(result).toEqual({ value: { item: { id: 'a', note: undefined, label: undefined } } });
  });

  it('reads null as left out for an optional field inside a recursive schema in strict mode', async () => {
    type Node = { name: string; note?: string; children: Node[] };
    const node: z.ZodType<Node> = z.lazy(() =>
      z.object({ name: z.string(), note: z.string().optional(), children: z.array(node) }),
    );
    const schema = z.object({ root: node });
    const sent = layer(true).processToJSONSchema(schema) as any;
    expect(JSON.stringify(sent)).toContain('$ref');

    const compat = layer(true).processToCompatSchema(schema);
    const result = await compat['~standard'].validate({
      root: { name: 'a', note: null, children: [{ name: 'b', note: null, children: [] }] },
    });
    expect(result).toEqual({
      value: { root: { name: 'a', note: undefined, children: [{ name: 'b', note: undefined, children: [] }] } },
    });
  });

  it('rejects values the removed keywords forbid', async () => {
    const schema = z.object({
      tags: z.array(z.string()).refine(tags => new Set(tags).size === tags.length, 'unique'),
      ids: z.array(z.string()).length(2),
      note: z.string().optional(),
    });
    for (const strict of [true, false]) {
      const compat = layer(strict, 'ft:gpt-4.1-mini:acme::abc123').processToCompatSchema(schema);
      const ok = await compat['~standard'].validate({ tags: ['a', 'b'], ids: ['x', 'y'], note: null });
      expect(ok).toEqual({ value: { tags: ['a', 'b'], ids: ['x', 'y'], note: undefined } });
      const bad = await compat['~standard'].validate({ tags: ['a', 'a'], ids: ['x'], note: null });
      expect('issues' in bad && bad.issues?.length).toBeGreaterThan(0);
    }
  });

  it('still checks a uniqueItems keyword strict mode removes', async () => {
    const jsonSchema = {
      type: 'object',
      properties: { tags: { type: 'array', items: S, uniqueItems: true } },
      required: ['tags'],
      additionalProperties: false,
    };
    const compat = layer(true).processToCompatSchema(jsonSchema as any);
    expect((compat['~standard'].jsonSchema.input({ target: 'draft-07' }) as any).properties.tags).toEqual({
      type: 'array',
      items: S,
      description: 'Items must be unique.',
    });
    expect('issues' in (await compat['~standard'].validate({ tags: ['a', 'a'] }))).toBe(true);
    expect('value' in (await compat['~standard'].validate({ tags: ['a', 'b'] }))).toBe(true);
  });

  it('keeps a date-time string a string', async () => {
    const compat = layer(true).processToCompatSchema(z.object({ at: z.string().datetime() }));
    expect(await compat['~standard'].validate({ at: '2026-12-16T00:00:00Z' })).toEqual({
      value: { at: '2026-12-16T00:00:00Z' },
    });
  });

  it('still turns a z.date() string into a Date', async () => {
    const compat = layer(true).processToCompatSchema(z.object({ at: z.date() }));
    const result = (await compat['~standard'].validate({ at: '2026-12-16T00:00:00Z' })) as { value: { at: Date } };
    expect(result.value.at).toBeInstanceOf(Date);
  });
  it('passes array entries through when the array has no item schema without strict mode', async () => {
    const schema = {
      type: 'object',
      properties: { tags: { type: 'array' } },
      required: ['tags'],
    } as JSONSchema7;
    const compat = layer(false).processToCompatSchema(schema);
    const result = await compat['~standard'].validate({ tags: ['a', 1, { b: null }] });
    expect(result).toEqual({ value: { tags: ['a', 1, { b: null }] } });
  });

  it('reads null as left out on the union branch the arguments match in strict mode', async () => {
    const schema = z.object({
      shape: z.union([
        z.object({ kind: z.literal('circle'), radius: z.number().optional() }),
        z.object({ kind: z.literal('square'), color: z.string().optional() }),
      ]),
    });
    const compat = layer(true).processToCompatSchema(schema);
    expect(await compat['~standard'].validate({ shape: { kind: 'circle', radius: null } })).toEqual({
      value: { shape: { kind: 'circle', radius: undefined } },
    });
    expect(await compat['~standard'].validate({ shape: { kind: 'square', color: null } })).toEqual({
      value: { shape: { kind: 'square', color: undefined } },
    });
  });

  it('follows a $ref to a definition with an empty name', async () => {
    const schema = {
      type: 'object',
      properties: { item: { $ref: '#/$defs/' } },
      required: ['item'],
      $defs: {
        '': { type: 'object', properties: { id: { type: 'string' }, note: { type: 'string' } }, required: ['id'] },
      },
    } as JSONSchema7;
    const compat = layer(false).processToCompatSchema(schema);
    const result = await compat['~standard'].validate({ item: { id: 'a', note: null } });
    expect(result).toEqual({ value: { item: { id: 'a', note: undefined } } });
  });

  it('lets an optional false property be left out with null in strict mode, and keeps a required one false', async () => {
    const schema = {
      type: 'object',
      properties: { name: { type: 'string' }, never: false, forbidden: false },
      required: ['name', 'forbidden'],
    } as JSONSchema7;
    const sent = layer(true).processToJSONSchema(schema) as any;
    expect(sent.required).toEqual(['name', 'never', 'forbidden']);
    expect(sent.properties.never).toEqual({ type: 'null' });
    expect(sent.properties.forbidden).toBe(false);

    // A required false property admits no arguments at all, so validation is checked without it.
    const { forbidden: _, ...properties } = schema.properties!;
    const compat = layer(true).processToCompatSchema({ ...schema, properties, required: ['name'] } as JSONSchema7);
    const result = await compat['~standard'].validate({ name: 'a', never: null });
    expect(result).toEqual({ value: { name: 'a', never: undefined } });
  });
});

// Paired live runs (gpt-5.4-mini and gpt-6-luna on Responses, gpt-5.4-mini and gpt-4.1-mini on Chat Completions,
// strict, 5 calls each, 20 per side): arguments valid against the original schema without and with the note.
// uri format 12→20, lookahead pattern 0→11, uniqueItems 3→10, not 0→15, contains 0→4, if/then/else 0→15;
// for fine-tuned models (same keywords removed on a base model): pattern 0→18, maxLength 0→13,
// minLength 2→9 (pattern 0→18 too, but see below). No note where it did not help: maximum 0→1, dependentRequired 20→20. maxItems, multipleOf and a pattern only fine-tuned models lose get no
// note either: with an auto tool choice those notes made models silently change what the user asked for (see below).
describe('OpenAI schema rules: a note for a constraint strict mode removes', () => {
  it.each<[string, JSONSchema7, string | undefined, string?]>([
    [
      'a uri format',
      { type: 'string', format: 'uri', description: 'Link.' },
      'Link. Must be a URI, for example https://example.com/page.',
    ],
    ['an unsupported format', { type: 'string', format: 'cuid' }, 'Must be a valid cuid.'],
    [
      'a lookahead pattern',
      { type: 'string', pattern: '^(?!0)\\d+$' },
      'Must match the regular expression ^(?!0)\\d+$.',
    ],
    ['uniqueItems', { type: 'array', items: S, uniqueItems: true }, 'Items must be unique.'],
    ['not with a const', { type: 'string', not: { const: 'black' } }, 'Must not be "black".'],
    ['not with a schema', { type: 'string', not: { enum: ['a', 'b'] } }, 'Must not match {"enum":["a","b"]}.'],
    [
      'contains with a const',
      { type: 'array', items: { type: 'integer' }, contains: { const: 0 } },
      'Must contain at least one item equal to 0.',
    ],
    [
      'dependentRequired',
      { type: 'object', properties: { a: S, b: S }, required: ['a', 'b'], dependentRequired: { a: ['b'] } },
      undefined,
    ],
  ])('describes %s', (_name, prop, description) => {
    expect(sentProperty(prop, true).description).toBe(description);
  });

  it('describes if/then/else on the object it sits on', () => {
    const schema = {
      ...closed({ kind: S, amount: { type: 'number' } }),
      if: { properties: { kind: { const: 'pct' } } },
      then: { properties: { amount: { maximum: 100 } } },
    } as JSONSchema7;
    expect(sentRoot(schema, true).description).toBe(
      'If it matches {"properties":{"kind":{"const":"pct"}}}, it must also match {"properties":{"amount":{"maximum":100}}}.',
    );
  });

  it('describes what a fine-tuned model loses, except number ranges', () => {
    const sent = (prop: JSONSchema7) =>
      (layer(true, 'ft:gpt-4.1-mini:acme::abc123').processToJSONSchema(rootFor(prop) as any) as any).properties.v;
    expect(sent({ type: 'string', minLength: 5, maxLength: 10 }).description).toBe(
      'At least 5 characters long. At most 10 characters long.',
    );
    expect(sent({ type: 'string', pattern: '^[A-Z]{3}$' })).toEqual({ type: 'string' });
    expect(sent({ type: 'integer', multipleOf: 5, minimum: 0, maximum: 10 })).toEqual({ type: 'integer' });
    expect(sent({ type: 'array', items: S, minItems: 1, maxItems: 2 }).description).toBe('At least 1 item.');
  });

  // With an auto tool choice, a maxItems note made models drop an item the user asked for (4 invitees, at most 3:
  // 14 of 20 calls sent 3 and said nothing) where without it they sent all 4 and Mastra's validation rejected the
  // call. So a fine-tuned model gets maxItems as removed, with no note, and validation still enforces it.
  // The same happened with multipleOf: asked for 10 bottles that ship in packs of 6, models given the note ordered 12
  // in 8 of 20 calls; without it they sent 10 and validation rejected the call.
  // A pattern note for a fine-tuned model made models invent a SKU that matched it (BLU-0001, MUG-0001) when the user
  // gave none, or rewrite the one they gave (mug42 to MUG-0042), where without it the call failed validation. A
  // pattern strict mode rejects for every model still gets the note every model gets, and only once.
  it('sends a pattern to a fine-tuned model without a note, unless strict mode rejects it for every model', () => {
    const ft = 'ft:gpt-4.1-mini:acme::abc123';
    const sku = { type: 'string', pattern: '^[A-Z]{3}-\\d{4}$', description: 'Stock keeping unit' } as JSONSchema7;
    expect(sentProperty(structuredClone(sku), true, ft)).toEqual({ type: 'string', description: 'Stock keeping unit' });
    const compat = layer(true, ft).processToCompatSchema(rootFor(sku) as any);
    expect((compat['~standard'].validate({ v: 'mug42' }) as any).issues?.length).toBeGreaterThan(0);
    expect((compat['~standard'].validate({ v: 'MUG-0042' }) as any).issues).toBeUndefined();
    expect(sentProperty(structuredClone(sku), true)).toEqual(sku);
    for (const prop of [
      { type: 'string', pattern: '^(?!0)\\d+$', format: 'uri' },
      { type: ['string', 'null'], pattern: '^(?!0)\\d+$', format: 'uri' },
    ] as JSONSchema7[]) {
      const base = sentProperty(structuredClone(prop), true).description;
      const tuned = sentProperty(structuredClone(prop), true, ft).description;
      expect(tuned).toBe(base);
      expect(tuned).toBe(
        'Must be a URI, for example https://example.com/page. Must match the regular expression ^(?!0)\\d+$.',
      );
    }
  });

  it('sends multipleOf to a fine-tuned model without a note, as if no note were written', () => {
    const ft = 'ft:gpt-4.1-mini:acme::abc123';
    const prop = { type: 'integer', multipleOf: 6, description: 'Number of bottles' } as JSONSchema7;
    expect(sentProperty(structuredClone(prop), true, ft)).toEqual({
      type: 'integer',
      description: 'Number of bottles',
    });
    const compat = layer(true, ft).processToCompatSchema(rootFor(prop) as any);
    expect((compat['~standard'].validate({ v: 10 }) as any).issues?.length).toBeGreaterThan(0);
    expect((compat['~standard'].validate({ v: 12 }) as any).issues).toBeUndefined();
    expect(sentProperty(structuredClone(prop), true)).toEqual(prop);
  });

  it('sends maxItems to a fine-tuned model without a note, as if no note were written', () => {
    const ft = 'ft:gpt-4.1-mini:acme::abc123';
    const prop = { type: 'array', items: S, maxItems: 3, description: 'Addresses to invite' } as JSONSchema7;
    expect(sentProperty(structuredClone(prop), true, ft)).toEqual({
      type: 'array',
      items: S,
      description: 'Addresses to invite',
    });
    expect(sentProperty({ type: 'array', items: S, maxItems: 3 } as JSONSchema7, true, ft)).toEqual({
      type: 'array',
      items: S,
    });
    const compat = layer(true, ft).processToCompatSchema(rootFor(prop) as any);
    const v = compat['~standard'].validate({ v: ['a', 'b', 'c', 'd'] });
    expect((v as any).issues?.length).toBeGreaterThan(0);
  });

  it('adds no note when nothing is removed, and describes a pattern removed in every mode', () => {
    expect(sentProperty({ type: 'string', format: 'email', pattern: '^a' }, true)).toEqual({
      type: 'string',
      format: 'email',
      pattern: '^a',
    });
    expect(sentProperty({ type: 'string', pattern: '^\\p{L}+$' }, false)).toEqual({
      type: 'string',
      description: 'Must match the regular expression ^\\p{L}+$.',
    });
  });
});

describe('OpenAI schema rules: strict limits', () => {
  const nested = (levels: number): JSONSchema7 => {
    let node: JSONSchema7 = S;
    for (let i = 0; i < levels; i++) node = closed({ n: node });
    return node;
  };
  const wide = (count: number): JSONSchema7 => {
    const groups: Record<string, JSONSchema7> = {};
    let left = count;
    for (let g = 0; left > 0; g++) {
      const size = Math.min(99, left - 1);
      const props: Record<string, JSONSchema7> = {};
      for (let i = 0; i < size; i++) props[`p${i}`] = S;
      groups[`g${g}`] = closed(props);
      left -= size + 1;
    }
    return closed(groups);
  };

  it('accepts 10 levels of objects and rejects 11 with a clear error', () => {
    expect(() => layer(true).processToJSONSchema(nested(10) as any)).not.toThrow();
    expect(() => layer(true).processToJSONSchema(nested(11) as any)).toThrow(OpenAISchemaLimitError);
    expect(() => layer(true).processToJSONSchema(nested(11) as any)).toThrow(
      'OpenAI strict mode allows at most 10 levels of nested objects; this schema has 11.',
    );
  });

  it('does not count arrays, anyOf or $defs as extra levels', () => {
    const viaArray = closed({ list: { type: 'array', items: nested(9) } });
    expect(() => layer(true).processToJSONSchema(viaArray as any)).not.toThrow();
    const viaDefs = { ...closed({ r: { $ref: '#/$defs/d' } }), $defs: { d: nested(10) } };
    expect(() => layer(true).processToJSONSchema(viaDefs as any)).not.toThrow();
  });

  it('counts the objects inside anyOf branches, not the anyOf, as levels', () => {
    // Same shape as the live cases: 10 objects each wrapped in anyOf with null were accepted, 11 were rejected.
    const nestedAnyOf = (levels: number): JSONSchema7 => {
      let node: JSONSchema7 = S;
      for (let i = 0; i < levels; i++) node = { anyOf: [closed({ n: node }), { type: 'null' }] };
      return closed({ v: node });
    };
    expect(() => layer(true).processToJSONSchema(nestedAnyOf(9) as any)).not.toThrow();
    expect(() => layer(true).processToJSONSchema(nestedAnyOf(10) as any)).toThrow(
      'OpenAI strict mode allows at most 10 levels of nested objects; this schema has 11.',
    );
  });

  it('accepts 5000 properties and rejects more with a clear error', () => {
    expect(() => layer(true).processToJSONSchema(wide(5000) as any)).not.toThrow();
    expect(() => layer(true).processToJSONSchema(wide(5002) as any)).toThrow(
      'OpenAI strict mode allows at most 5000 object properties in a schema; this schema has 5002.',
    );
  });

  it('counts every enum, $defs included, against the 1000-value limit on Chat Completions only', () => {
    const values = (n: number, prefix: string) => Array.from({ length: n }, (_, i) => `${prefix}${i}`);
    const twoEnums = {
      ...closed({ a: { type: 'string', enum: values(600, 'a') }, b: { $ref: '#/$defs/b' } }),
      $defs: { b: { type: 'string', enum: values(600, 'b') } },
    };
    const single1000 = closed({ a: { type: 'string', enum: values(1000, 'a') } });

    expect(() => layer(true, 'gpt-4.1-mini', 'openai.chat').processToJSONSchema(twoEnums as any)).toThrow(
      'OpenAI Chat Completions strict mode allows at most 1000 enum values in a schema; this schema has 1200.',
    );
    expect(() => layer(true, 'gpt-4.1-mini', 'openai.chat').processToJSONSchema(single1000 as any)).not.toThrow();
    expect(() => layer(true, 'gpt-4.1-mini', 'openai.responses').processToJSONSchema(twoEnums as any)).not.toThrow();
    expect(() => layer(false, 'gpt-4.1-mini', 'openai.chat').processToJSONSchema(twoEnums as any)).not.toThrow();
  });

  it('applies no limits without strict mode or on Groq', () => {
    expect(() => layer(false).processToJSONSchema(nested(11) as any)).not.toThrow();
    const groq = new OpenAISchemaCompatLayer({
      provider: 'groq.chat',
      modelId: 'openai/gpt-oss-120b',
      supportsStructuredOutputs: false,
    });
    expect(() => groq.processToJSONSchema(nested(11) as any)).not.toThrow();
  });
});

// Strict mode cannot express an object with open keys: every object must list its keys and set
// `additionalProperties: false`. Closing a map that way leaves the model no key to send, so the tool would receive
// an empty object. A map is sent as a list of `{ key, value }` entries instead, and read back into the map before
// the arguments are validated against the original schema.
describe('OpenAI schema rules: a map in strict mode is sent as key/value entries', () => {
  const entries = (value: JSONSchema7 | boolean, key: JSONSchema7 = S): JSONSchema7 => ({
    type: 'array',
    items: {
      type: 'object',
      properties: { key, value } as Record<string, JSONSchema7>,
      required: ['key', 'value'],
      additionalProperties: false,
    },
  });
  const read = (strict: boolean, schema: z.ZodTypeAny, value: unknown) =>
    layer(strict).processToCompatSchema(schema)['~standard'].validate(value) as any;

  it.each(['definitions', '$defs'])('keeps %s on a root map', async keyword => {
    const schema = {
      type: 'object',
      additionalProperties: { $ref: `#/${keyword}/value` },
      [keyword]: { value: S },
    } as JSONSchema7;
    expect(sentRoot(schema, true)[keyword].value).toEqual(S);
    const compat = layer(true).processToCompatSchema(schema);
    expect(await compat['~standard'].validate({ entries: [{ key: 'color', value: 'red' }] })).toEqual({
      value: { color: 'red' },
    });
  });

  it.each(['definitions', '$defs'])('round trips a map defined in %s', async keyword => {
    const schema = {
      ...rootFor({ $ref: `#/${keyword}/tags` }),
      [keyword]: { tags: { type: 'object', additionalProperties: S } },
    };
    expect(sentRoot(schema, true)[keyword].tags).toEqual(entries(S));
    const compat = layer(true).processToCompatSchema(schema);
    expect(await compat['~standard'].validate({ v: [{ key: 'color', value: 'red' }] })).toEqual({
      value: { v: { color: 'red' } },
    });
  });

  it.each([true, false])('checks omission before filtering constraints (strict: %s)', async strict => {
    const schema = { type: 'object', properties: { a: { not: { const: { code: 'reserved' } } } } } as JSONSchema7;
    const compat = layer(strict).processToCompatSchema(schema);
    expect(await compat['~standard'].validate({ a: null })).toEqual({ value: { a: null } });
  });

  it('does not restrict unmatched keys to a single pattern', () => {
    const map = { type: 'object', patternProperties: { '^x': S } } as JSONSchema7;
    expect(() => sentProperty({ ...map, additionalProperties: true }, true)).toThrow(OpenAISchemaLimitError);
    expect(() => sentProperty(map, true)).toThrow(OpenAISchemaLimitError);
    expect(sentProperty({ ...map, additionalProperties: false }, true)).toEqual(entries(S, { ...S, pattern: '^x' }));
  });

  it.each([true, false])('refuses invalid local reference encoding (strict: %s)', strict => {
    const schema = { type: 'object', properties: { field: { $ref: '#/definitions/invalid%' } } } as JSONSchema7;
    expect(() => layer(strict).processToJSONSchema(schema)).toThrow(OpenAISchemaLimitError);
  });

  it('normalizes optional fields inside map values with properties: {}', async () => {
    const schema = rootFor({
      type: 'object',
      properties: {},
      additionalProperties: { type: 'object', properties: { label: S } },
    });
    const compat = layer(false).processToCompatSchema(schema);
    expect(await compat['~standard'].validate({ v: { a: { label: null } } })).toEqual({
      value: { v: { a: { label: undefined } } },
    });
  });

  it('distinguishes lists from maps and rejects ambiguous inputs', () => {
    const list = z.array(z.object({ key: z.string(), value: z.string() }));
    const map = z.record(z.string(), z.number());
    for (const branch of [z.union([map, list]), z.union([list, map])]) {
      const schema = z.object({ v: branch });
      for (const strict of [true, false])
        expect(read(strict, schema, { v: [{ key: 'a', value: 'x' }] }).value).toEqual({
          v: [{ key: 'a', value: 'x' }],
        });
      expect(read(true, schema, { v: [{ key: 'a', value: 1 }] }).value).toEqual({ v: { a: 1 } });
      expect(read(true, schema, { v: [] }).issues?.[0].message).toMatch(/ambiguous/i);
    }
  });

  it('sends a z.record() field as entries in strict mode, and as written without it', () => {
    const schema = z.object({ tags: z.record(z.string(), z.string()) });
    const sent = sentRoot(schema, true);
    expect(sent.properties.tags).toEqual(entries(S));
    expect(sent.required).toEqual(['tags']);
    expect(JSON.stringify(sent)).not.toContain('x-entries');
    expect(sentRoot(schema, false).properties.tags).toEqual(asConverted(schema).properties.tags);
  });

  it('keeps the key rules and the value schema of a map', () => {
    const prop = {
      type: 'object',
      propertyNames: { pattern: '^[a-z]+$' },
      additionalProperties: { type: 'integer', minimum: 0 },
    } as JSONSchema7;
    expect(sentProperty(prop, true)).toEqual(
      entries({ type: 'integer', minimum: 0 }, { type: 'string', pattern: '^[a-z]+$' }),
    );
  });

  it('lets an optional map be left out with null, and nests maps inside arrays and other maps', () => {
    const schema = z.object({
      labels: z.record(z.string(), z.string()).optional(),
      groups: z.array(z.object({ meta: z.record(z.string(), z.record(z.string(), z.number())) })),
    });
    const sent = sentRoot(schema, true);
    expect(sent.properties.labels).toEqual({ ...entries(S), type: ['array', 'null'] });
    expect(sent.properties.groups.items.properties.meta).toEqual(entries(entries({ type: 'number' })));
  });

  it('reads entries back into the map, at any depth, before validating against the original schema', () => {
    const schema = z.object({
      tags: z.record(z.string(), z.string()),
      empty: z.record(z.string(), z.string()),
      labels: z.record(z.string(), z.string()).optional(),
      groups: z.array(z.object({ meta: z.record(z.string(), z.record(z.string(), z.number())) })),
    });
    const result = read(true, schema, {
      tags: [
        { key: 'color', value: 'red' },
        { key: 'size', value: 'L' },
      ],
      empty: [],
      labels: null,
      groups: [{ meta: [{ key: 'a', value: [{ key: 'x', value: 1 }] }] }],
    });
    expect(result.issues).toBeUndefined();
    expect(result.value).toEqual({
      tags: { color: 'red', size: 'L' },
      empty: {},
      labels: undefined,
      groups: [{ meta: { a: { x: 1 } } }],
    });
  });

  it('rejects entries when no strict rewrite ran', () => {
    const result = read(false, z.object({ tags: z.record(z.string(), z.string()) }), {
      tags: [{ key: 'color', value: 'red' }],
    });
    expect(result.issues).toBeDefined();
    expect(read(false, z.object({ tags: z.record(z.string(), z.string()) }), { tags: { color: 'red' } }).value).toEqual(
      {
        tags: { color: 'red' },
      },
    );
  });

  it('rejects a key sent twice instead of keeping one of the values', () => {
    const result = read(true, z.object({ tags: z.record(z.string(), z.string()) }), {
      tags: [
        { key: 'color', value: 'red' },
        { key: 'color', value: 'blue' },
      ],
    });
    expect(result.issues?.[0]).toMatchObject({ path: ['tags'], message: expect.stringContaining('"color"') });
  });

  it('refuses a map strict mode cannot express as entries, instead of sending it closed', () => {
    const mixed = { type: 'object', properties: { a: S }, required: ['a'], additionalProperties: { type: 'number' } };
    expect(() => sentProperty(mixed as JSONSchema7, true)).toThrow(OpenAISchemaLimitError);
    const twoPatterns = { type: 'object', patternProperties: { '^a': S, '^b': { type: 'number' } } } as JSONSchema7;
    expect(() => sentProperty(twoPatterns, true)).toThrow(OpenAISchemaLimitError);
  });

  it('sends a tool whose input is a map as { entries }, and reads it back', () => {
    const schema = z.record(z.string(), z.number());
    expect(sentRoot(schema, true)).toEqual({
      type: 'object',
      properties: { entries: entries({ type: 'number' }) },
      required: ['entries'],
      additionalProperties: false,
    });
    expect(read(true, schema, { entries: [{ key: 'a', value: 1 }] }).value).toEqual({ a: 1 });
  });

  it('round trips propertyNames-only maps without opening closed objects', async () => {
    const map: JSONSchema7 = { type: 'object', propertyNames: { pattern: '^[a-z]+$' } };
    const encoded = entries(true, { type: 'string', pattern: '^[a-z]+$' });
    expect(sentRoot(map, true).properties.entries).toEqual(encoded);
    expect(sentProperty(map, true)).toEqual(encoded);
    expect(sentProperty(map, false)).toEqual(map);
    expect(sentProperty({ type: 'object', propertyNames: true }, true)).toEqual(entries(true));
    expect(sentProperty({ type: 'object' }, true)).toEqual(closed({}));
    expect(sentProperty({ ...map, additionalProperties: false }, true)).toEqual(closed({}));
    const input = [{ key: 'color', value: 'red' }];
    const root = layer(true).processToCompatSchema(map);
    const nested = layer(true).processToCompatSchema(rootFor(map));
    expect(await root['~standard'].validate({ entries: input })).toEqual({ value: { color: 'red' } });
    expect(await nested['~standard'].validate({ v: input })).toEqual({ value: { v: { color: 'red' } } });
  });

  it('round trips explicit additionalProperties true maps at the root and nested', async () => {
    const map: JSONSchema7 = { type: 'object', additionalProperties: true };
    const input = [
      { key: 'color', value: 'red' },
      { key: 'size', value: 4 },
    ];
    const value = { color: 'red', size: 4 };
    expect(sentRoot(map, true).properties.entries).toEqual(entries(true));
    expect(sentProperty(map, true)).toEqual(entries(true));
    expect(sentProperty(map, false)).toEqual(map);
    const root = layer(true).processToCompatSchema(map);
    const nested = layer(true).processToCompatSchema(rootFor(map));
    expect(await root['~standard'].validate({ entries: input })).toEqual({ value });
    expect(await nested['~standard'].validate({ v: input })).toEqual({ value: { v: value } });
  });

  it('still closes an object that only allows extra keys, since it declares no map', () => {
    const passthrough = {
      type: 'object',
      properties: { a: S },
      required: ['a'],
      additionalProperties: true,
    } as JSONSchema7;
    expect(sentProperty(passthrough, true)).toEqual(closed({ a: S }));
  });
});
