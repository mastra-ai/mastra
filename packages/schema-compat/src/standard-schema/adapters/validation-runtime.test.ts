import type { JSONSchema7 } from 'json-schema';
import { describe, expect, it } from 'vitest';
import * as ajvRuntime from './validation-runtime';
import * as workerdRuntime from './validation-runtime.workerd';

// The two implementations of `@mastra/schema-compat/validation-runtime`. Export conditions pick one:
// Ajv by default, the interpreter under `workerd`. The same tool has to accept and reject the same
// input in Node and on Cloudflare Workers, so every case below runs through both.
const verdict = (runtime: typeof ajvRuntime, schema: JSONSchema7, value: unknown) => {
  const { validate } = runtime.compile(schema);
  const valid = Boolean(validate(value));
  return { valid, paths: valid ? [] : [...new Set((validate.errors ?? []).map(error => error.instancePath))].sort() };
};

const person: JSONSchema7 = {
  type: 'object',
  properties: {
    name: { type: 'string', minLength: 1 },
    age: { type: 'integer', minimum: 0, maximum: 150 },
    tags: { type: 'array', items: { type: 'string' }, uniqueItems: true, maxItems: 3 },
    role: { enum: ['admin', 'user'] },
  },
  required: ['name', 'age'],
  additionalProperties: false,
};

const cases: [name: string, schema: JSONSchema7, valid: unknown[], invalid: unknown[]][] = [
  [
    'objects',
    person,
    [
      { name: 'Ada', age: 36 },
      { name: 'Ada', age: 36, tags: ['a', 'b'], role: 'admin' },
    ],
    [
      { name: 'Ada' },
      { name: '', age: 36 },
      { name: 'Ada', age: 'old' },
      { name: 'Ada', age: 1.5 },
      { name: 'Ada', age: 200 },
      { name: 'Ada', age: 36, extra: true },
      { name: 'Ada', age: 36, tags: ['a', 'a'] },
      { name: 'Ada', age: 36, tags: ['a', 'b', 'c', 'd'] },
      { name: 'Ada', age: 36, tags: ['a', 7] },
      { name: 'Ada', age: 36, role: 'root' },
      null,
      'Ada',
    ],
  ],
  [
    'combinators',
    {
      type: 'object',
      properties: {
        id: { anyOf: [{ type: 'string', pattern: '^[a-z]+$' }, { type: 'integer' }] },
        kind: { oneOf: [{ const: 'a' }, { const: 'b' }] },
        size: { allOf: [{ type: 'number' }, { exclusiveMinimum: 0 }] },
        flag: { not: { type: 'null' } },
      },
      required: ['id'],
    },
    [{ id: 'abc' }, { id: 7, kind: 'a', size: 0.5, flag: false }],
    [{ id: 'ABC' }, { id: 1.5 }, { id: 'a', kind: 'c' }, { id: 'a', size: 0 }, { id: 'a', flag: null }, {}],
  ],
  [
    'conditionals',
    {
      type: 'object',
      properties: { country: { type: 'string' }, zip: { type: 'string' } },
      if: { properties: { country: { const: 'US' } }, required: ['country'] },
      then: { required: ['zip'] },
    },
    [{ country: 'NO' }, { country: 'US', zip: '10001' }, {}],
    [{ country: 'US' }],
  ],
  [
    'draft-07 $ref through definitions',
    {
      type: 'object',
      properties: { address: { $ref: '#/definitions/address' } },
      required: ['address'],
      definitions: { address: { type: 'object', properties: { city: { type: 'string' } }, required: ['city'] } },
    },
    [{ address: { city: 'Oslo' } }],
    [{ address: { city: 7 } }, { address: {} }, {}],
  ],
  [
    'draft 2020-12 recursive $defs and prefixItems',
    {
      $schema: 'https://json-schema.org/draft/2020-12/schema',
      type: 'object',
      properties: {
        root: { $ref: '#/$defs/node' },
        pair: { type: 'array', prefixItems: [{ type: 'string' }, { type: 'number' }], items: false },
      },
      $defs: {
        node: {
          type: 'object',
          properties: { name: { type: 'string' }, children: { type: 'array', items: { $ref: '#/$defs/node' } } },
          required: ['name'],
        },
      },
    } as JSONSchema7,
    [{ root: { name: 'a', children: [{ name: 'b', children: [{ name: 'c' }] }] } }, { pair: ['a', 1] }],
    [{ root: { name: 'a', children: [{ children: [] }] } }, { pair: [1, 'a'] }, { pair: ['a', 1, 2] }],
  ],
  [
    'formats',
    {
      type: 'object',
      properties: {
        id: { type: 'string', format: 'uuid' },
        at: { type: 'string', format: 'date-time' },
        day: { type: 'string', format: 'date' },
        site: { type: 'string', format: 'uri' },
        mail: { type: 'string', format: 'email' },
        ip: { type: 'string', format: 'ipv4' },
      },
    },
    [
      {
        id: '0f8fad5b-d9cb-469f-a165-70867728950e',
        at: '2026-11-05T10:00:00Z',
        day: '2026-11-05',
        site: 'https://mastra.ai',
        mail: 'ada@example.com',
        ip: '10.0.0.1',
      },
    ],
    [
      { id: 'nope' },
      { at: 'tomorrow' },
      { day: '2026-13-45' },
      { site: 'not a uri' },
      { mail: 'not-an-email' },
      { ip: '999.0.0.1' },
    ],
  ],
  ['numbers', { type: 'number', multipleOf: 0.5, minimum: -1 }, [0, 1.5, -1], [0.3, -1.5, '1', null]],
];

describe('validation runtimes: Ajv (default) and the interpreter (workerd)', () => {
  describe.each(cases)('%s', (_name, schema, valid, invalid) => {
    it.each(valid.map(value => [JSON.stringify(value), value]))('both accept %s', (_label, value) => {
      expect(verdict(ajvRuntime, schema, value)).toEqual({ valid: true, paths: [] });
      expect(verdict(workerdRuntime, schema, value)).toEqual({ valid: true, paths: [] });
    });

    it.each(invalid.map(value => [JSON.stringify(value), value]))(
      'both reject %s at the same paths',
      (_label, value) => {
        const expected = verdict(ajvRuntime, schema, value);
        expect(expected.valid).toBe(false);
        expect(verdict(workerdRuntime, schema, value)).toEqual(expected);
      },
    );
  });

  // Known differences, documented in the Cloudflare deployer reference. If one of these starts failing,
  // the interpreter caught up with Ajv: update the docs and move the case into the matrix above.
  describe('known differences', () => {
    it('the interpreter accepts 0.3 as a multiple of 0.1, Ajv rejects it', () => {
      const schema: JSONSchema7 = { type: 'number', multipleOf: 0.1 };
      expect(verdict(ajvRuntime, schema, 0.3).valid).toBe(false);
      expect(verdict(workerdRuntime, schema, 0.3).valid).toBe(true);
      expect(verdict(workerdRuntime, schema, 0.35).valid).toBe(false);
    });

    it('the interpreter accepts "a@b" as an email, Ajv rejects it', () => {
      const schema: JSONSchema7 = { type: 'string', format: 'email' };
      expect(verdict(ajvRuntime, schema, 'a@b').valid).toBe(false);
      expect(verdict(workerdRuntime, schema, 'a@b').valid).toBe(true);
    });

    // Ajv only knows the drafts it was built with: draft-07, and 2020-12 through its own class. A schema
    // that declares any other draft fails to compile there. The interpreter validates it instead, as the
    // declared draft for 2019-09 and draft-04, and as draft-07 otherwise.
    it.each([
      ['2019-09', 'https://json-schema.org/draft/2019-09/schema'],
      ['draft-04', 'http://json-schema.org/draft-04/schema#'],
      ['draft-06', 'http://json-schema.org/draft-06/schema#'],
    ])('the interpreter validates a schema that declares %s, Ajv cannot compile it', (_draft, $schema) => {
      const schema: JSONSchema7 = { $schema, type: 'object', properties: { n: { type: 'integer' } }, required: ['n'] };
      expect(() => ajvRuntime.compile(schema)).toThrow(`no schema with key or ref "${$schema}"`);
      expect(verdict(workerdRuntime, schema, { n: 1 })).toEqual({ valid: true, paths: [] });
      expect(verdict(workerdRuntime, schema, { n: 1.5 })).toEqual({ valid: false, paths: ['/n'] });
      expect(verdict(workerdRuntime, schema, {})).toEqual({ valid: false, paths: [''] });
    });
  });

  describe('Ajv customization on Workers', () => {
    const custom = { formats: { even: /^\d*[02468]$/ } };

    it('throws for ajvOptions instead of validating without them', () => {
      expect(() => workerdRuntime.assertSupported(custom)).toThrow(/ajvOptions are not supported.*Cloudflare Workers/);
      expect(() => workerdRuntime.compile({ type: 'string', format: 'even' }, custom)).toThrow(
        /ajvOptions are not supported/,
      );
      expect(() => workerdRuntime.assertSupported(undefined)).not.toThrow();
      expect(() => ajvRuntime.assertSupported(custom)).not.toThrow();
    });

    it('throws for getAjv() and $async schemas', () => {
      expect(() => workerdRuntime.compile({ type: 'string' }).getAjv()).toThrow(/getAjv\(\) is not supported/);
      expect(() => workerdRuntime.compile({ $async: true, type: 'string' } as JSONSchema7)).toThrow(
        /\$async are not supported/,
      );
    });
  });

  // Tool input comes from callers, so reporting errors has to stay cheap however much of it is invalid.
  describe('large invalid input', () => {
    const schema: JSONSchema7 = { type: 'object', properties: { xs: { type: 'array', items: { type: 'string' } } } };
    const numbers = (length: number) => ({ xs: Array.from({ length }, (_, index) => index) });

    // Comparing every error against every other one took about 8 seconds here; one pass takes milliseconds.
    it('reports 40,000 invalid array items at the same paths as Ajv', { timeout: 2_000 }, () => {
      const expected = verdict(ajvRuntime, schema, numbers(40_000));
      expect(expected.paths).toHaveLength(40_000);
      expect(verdict(workerdRuntime, schema, numbers(40_000))).toEqual(expected);
    });

    // Past roughly 55,000 errors the interpreter overflows the call stack while collecting them.
    it('still rejects 500,000 invalid array items, at the first one', () => {
      expect(verdict(workerdRuntime, schema, numbers(500_000))).toEqual({ valid: false, paths: ['/xs/0'] });
      expect(verdict(ajvRuntime, schema, numbers(500_000)).valid).toBe(false);
    });
  });

  it('both report keyword and params for required and type errors (#32643)', () => {
    const schema: JSONSchema7 = {
      type: 'object',
      properties: { 'a "b"': { type: 'string' }, n: { type: 'integer' } },
      required: ['a "b"'],
    };
    const keywords = (runtime: typeof ajvRuntime) => {
      const { validate } = runtime.compile(schema);
      validate({ n: 'x' });
      return (validate.errors ?? [])
        .map(({ instancePath, keyword, params }) => ({
          instancePath,
          keyword,
          params: keyword === 'required' ? { missingProperty: params?.missingProperty } : { type: params?.type },
        }))
        .sort((x, y) => x.instancePath.localeCompare(y.instancePath));
    };
    expect(keywords(ajvRuntime)).toEqual([
      { instancePath: '', keyword: 'required', params: { missingProperty: 'a "b"' } },
      { instancePath: '/n', keyword: 'type', params: { type: 'integer' } },
    ]);
    expect(keywords(workerdRuntime)).toEqual(keywords(ajvRuntime));
  });

  it('does not modify the schema it is given', () => {
    const schema: JSONSchema7 = {
      type: 'object',
      properties: { a: { $ref: '#/definitions/a' } },
      definitions: { a: { type: 'string' } },
    };
    const before = JSON.stringify(schema);
    workerdRuntime.compile(schema).validate({ a: 1 });
    expect(JSON.stringify(schema)).toBe(before);
  });
});
