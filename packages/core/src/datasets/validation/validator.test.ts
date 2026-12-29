import { afterEach, describe, expect, it } from 'vitest';
import { SchemaValidationError } from './errors';
import { SafeRegExp, UnsupportedSchemaPatternError } from './safe-regex';
import { assertSupportedPatterns, createValidator } from './validator';

const catastrophic = 'a'.repeat(5000) + '!';

describe('SafeRegExp', () => {
  it('matches like RegExp for supported syntax', () => {
    const re = new SafeRegExp('^[a-z]+\\d{2}$', 'i');
    expect(re).toBeInstanceOf(RegExp);
    expect(re.test('ABC12')).toBe(true);
    expect(re.test('abc1')).toBe(false);
    expect('xbcy'.match(new SafeRegExp('b(c)'))?.[1]).toBe('c');
    expect([...'a1b2'.matchAll(new SafeRegExp('\\d', 'g'))].map(m => m[0])).toEqual(['1', '2']);
  });

  it('runs nested-quantifier patterns in linear time', () => {
    // Assembled at runtime: these are intentionally catastrophic for backtracking engines and must
    // only ever reach RE2, so keep them out of static regex analysis.
    const nestedPlus = ['^(', 'a+', ')+$'].join('');
    const optionalRepeat = ['^(', 'a?a', ')*$'].join('');
    for (const pattern of [nestedPlus, optionalRepeat, 'a*a*a*a*a*b', '\\s+$']) {
      const start = performance.now();
      new SafeRegExp(pattern).test(pattern === '\\s+$' ? ' '.repeat(5000) + 'x' : catastrophic);
      expect(performance.now() - start).toBeLessThan(100);
    }
  });

  it('rejects lookarounds and backreferences', () => {
    expect(() => new SafeRegExp('(?=a)b')).toThrow(UnsupportedSchemaPatternError);
    expect(() => new SafeRegExp('(a)\\1')).toThrow(UnsupportedSchemaPatternError);
  });

  it('accepts ECMA-262 escapes RE2 spells differently', () => {
    expect(new SafeRegExp('^[\\^@-\\u007F]*$').test('abc~')).toBe(true);
    expect(new SafeRegExp('^[\\^@-\\u007F]*$').test('é')).toBe(false);
    expect(new SafeRegExp('^\\u{1F600}$', 'u').test('😀')).toBe(true);
    expect(new SafeRegExp('^\\cA$').test('\u0001')).toBe(true);
    expect(new SafeRegExp('^\\\\u0041$').test('\\u0041')).toBe(true);
  });

  it('rejects RE2-only syntax that native RegExp cannot compile', () => {
    expect(() => new SafeRegExp('(?i)foo')).toThrow(UnsupportedSchemaPatternError);
  });

  it('inspects properties whose names collide with data keywords', () => {
    for (const name of ['const', 'enum', 'default', 'examples']) {
      expect(() =>
        assertSupportedPatterns({ type: 'object', properties: { [name]: { type: 'string', pattern: '(?=a)' } } }),
      ).toThrow(UnsupportedSchemaPatternError);
    }
  });
});

describe('SchemaValidator regex patterns', () => {
  it('validates `pattern` with RE2 and stays fast on malicious input', () => {
    const validator = createValidator();
    const schema = { type: 'object', properties: { name: { type: 'string', pattern: '^(a+)+$' } } } as const;

    expect(() => validator.validate({ name: 'aaa' }, schema, 'input', 'k1')).not.toThrow();

    const start = performance.now();
    expect(() => validator.validate({ name: catastrophic }, schema, 'input', 'k1')).toThrow(SchemaValidationError);
    expect(performance.now() - start).toBeLessThan(100);
  });

  it('validates `patternProperties` with RE2', () => {
    const validator = createValidator();
    const schema = { type: 'object', patternProperties: { '^(a+)+$': { type: 'number' } } } as const;

    expect(() => validator.validate({ aa: 1 }, schema, 'input', 'k2')).not.toThrow();
    expect(() => validator.validate({ aa: 'x' }, schema, 'input', 'k2')).toThrow(SchemaValidationError);

    const start = performance.now();
    validator.validate({ [catastrophic]: 1 }, schema, 'input', 'k2');
    expect(performance.now() - start).toBeLessThan(100);
  });

  it('rejects unsupported syntax when the schema compiles', () => {
    const validator = createValidator();
    const schema = { type: 'object', properties: { a: { type: 'string', pattern: '^(?!x)' } } } as const;
    expect(() => validator.validate({ a: 'y' }, schema, 'input', 'k3')).toThrow(UnsupportedSchemaPatternError);
    expect(() => assertSupportedPatterns({ patternProperties: { '(a)\\1': {} } })).toThrow(
      UnsupportedSchemaPatternError,
    );
  });

  it('ignores `pattern` strings inside data keywords', () => {
    expect(() => assertSupportedPatterns({ const: { pattern: '(?=a)' }, default: { pattern: '(?=a)' } })).not.toThrow();
  });
});

describe('SchemaValidator cache', () => {
  it('recompiles when the schema under a cache key changes', () => {
    const validator = createValidator();
    const numberSchema = { type: 'object', properties: { a: { type: 'number' } }, required: ['a'] } as const;
    const stringSchema = { type: 'object', properties: { a: { type: 'string' } }, required: ['a'] } as const;

    expect(() => validator.validate({ a: 1 }, numberSchema, 'input', 'dataset:x:input')).not.toThrow();
    expect(() => validator.validate({ a: 1 }, stringSchema, 'input', 'dataset:x:input')).toThrow(SchemaValidationError);
    expect(() => validator.validate({ a: 1 }, { ...numberSchema }, 'input', 'dataset:x:input')).not.toThrow();
  });

  it('recompiles when the schema object is mutated in place', () => {
    const validator = createValidator();
    const schema: any = { type: 'object', properties: { a: { type: 'string' } }, required: ['a'] };

    expect(() => validator.validate({ a: 'x' }, schema, 'input', 'dataset:y:input')).not.toThrow();
    schema.properties.a.type = 'number';
    expect(() => validator.validate({ a: 1 }, schema, 'input', 'dataset:y:input')).not.toThrow();
    expect(() => validator.validate({ a: 'x' }, schema, 'input', 'dataset:y:input')).toThrow(SchemaValidationError);
  });

  it('clearCache evicts the cached validator for a key', () => {
    const validator = createValidator();
    const schema = { type: 'object', properties: { a: { type: 'number' } }, required: ['a'] } as const;
    const cache = (validator as any).cache as Map<string, unknown>;

    validator.validate({ a: 1 }, schema, 'input', 'dataset:z:input');
    expect(cache.has('dataset:z:input')).toBe(true);
    validator.clearCache('dataset:z:input');
    expect(cache.has('dataset:z:input')).toBe(false);
  });
});

describe('SchemaValidator code generation', () => {
  // Each payload sets `globalThis.__schemaInjection` if it escapes the literal or comment the generator writes it into.
  const payloads = [
    '(globalThis.__schemaInjection=1)',
    '"+(globalThis.__schemaInjection=1)+"',
    "'+(globalThis.__schemaInjection=1)+'",
    '`+(globalThis.__schemaInjection=1)+`',
    '${globalThis.__schemaInjection=1}',
    '\\"+(globalThis.__schemaInjection=1)+"',
    '"),(globalThis.__schemaInjection=1),("',
    '*/[(globalThis.__schemaInjection=1)]:0,/*',
    '\n*/[(globalThis.__schemaInjection=1)]:0,/**\n',
    '\n(globalThis.__schemaInjection=1)//',
    '\u2028(globalThis.__schemaInjection=1)//',
    '+(globalThis.__schemaInjection=1))}))//',
  ];
  // An own `__proto__` key, as JSON.parse creates it from a request body
  const withProtoKey = (p: string) => Object.assign(JSON.parse('{"__proto__":{"__schemaInjection":1}}'), { [p]: p });
  const variants = (key: string) =>
    ['a', 'b'].map(value => ({
      type: 'object',
      properties: { [key]: { type: 'string', const: value } },
      required: [key],
    }));

  // Every place a caller value reaches the generated source, including Mastra's overrides
  const positions: Array<[string, (p: string) => object, unknown]> = [
    ['description', p => ({ type: 'string', description: p }), 'x'],
    [
      'object and property description',
      p => ({ type: 'object', description: p, properties: { a: { type: 'string', description: p } } }),
      { a: 'x' },
    ],
    ['property name', p => ({ type: 'object', properties: { [p]: { type: 'string' } }, required: [p] }), { a: 'x' }],
    [
      'patternProperties key',
      p => ({
        type: 'object',
        properties: { [p]: {} },
        patternProperties: { [p]: { type: 'string' } },
        additionalProperties: { type: 'string' },
      }),
      { a: 'x' },
    ],
    ['pattern', p => ({ type: 'string', pattern: p }), 'x'],
    ['enum', p => ({ enum: [p] }), 'x'],
    ['enum of strings', p => ({ enum: [p, 'x'] }), 'x'],
    ['enum of mixed values', p => ({ enum: [p, 1, withProtoKey(p)] }), 'x'],
    ['const', p => ({ const: withProtoKey(p) }), {}],
    [
      'default',
      p => ({ type: 'object', default: withProtoKey(p), properties: { a: { type: 'string', default: p } } }),
      {},
    ],
    ['errorMessage', p => ({ type: 'string', minLength: 2, errorMessage: { minLength: p } }), 'x'],
    ['numeric keyword given a string', p => ({ type: 'array', minItems: p, maxItems: p }), []],
    [
      'keywords the generator ignores',
      p => ({ type: 'string', title: p, format: p, $ref: p, $comment: p, examples: [p] }),
      'x',
    ],
    [
      // Two strings that only break out if the generated source is edited as text afterwards
      'two descriptions around generated code',
      p => ({
        type: 'object',
        properties: {
          a: { type: 'string', description: '.reduce<' },
          b: { not: { type: 'string', description: p } },
          c: { type: 'array', uniqueItems: true, errorMessage: { uniqueItems: p } },
        },
      }),
      {},
    ],
    ['oneOf discriminator', p => ({ oneOf: variants(p), discriminator: { propertyName: p } }), { a: 'a' }],
    ['anyOf with a const property', p => ({ anyOf: variants(p) }), { a: 'a' }],
    [
      'contentSchema',
      p => ({
        type: 'string',
        contentMediaType: 'application/json',
        contentSchema: { oneOf: variants(p), discriminator: { propertyName: p }, description: p },
      }),
      '{"a":"a"}',
    ],
  ];

  afterEach(() => {
    delete (globalThis as any).__schemaInjection;
  });

  it.each(positions)('never runs caller text from %s', (_, schema, data) => {
    for (const payload of payloads) {
      let error: unknown;
      try {
        createValidator().validate(data, schema(payload) as any, 'input', 'k');
      } catch (e) {
        error = e;
      }
      expect((globalThis as any).__schemaInjection, JSON.stringify(payload)).toBeUndefined();
      expect([undefined, SchemaValidationError, UnsupportedSchemaPatternError]).toContain(
        error === undefined ? undefined : (error as object).constructor,
      );
    }
  });

  it('keeps schema text exactly as written', () => {
    const text = 'items.reduce<number>((a, b) => a + b, 0)';
    const schema = { type: 'object', properties: { code: { const: text }, kind: { enum: [text, 'x'] } } };
    const validator = createValidator();

    expect(() => validator.validate({ code: text, kind: text }, schema as any, 'input', 'k')).not.toThrow();
    expect(() => validator.validate({ code: 'items.reduce((a, b) => a + b, 0)' }, schema as any, 'input', 'k')).toThrow(
      SchemaValidationError,
    );
  });

  it('validates a discriminated oneOf inside contentSchema', () => {
    const schema = {
      type: 'string',
      contentMediaType: 'application/json',
      contentSchema: { oneOf: variants('kind'), discriminator: { propertyName: 'kind' } },
    };
    const validator = createValidator();

    expect(() => validator.validate('{"kind":"a"}', schema as any, 'input', 'k')).not.toThrow();
    expect(() => validator.validate('{"kind":"c"}', schema as any, 'input', 'k')).toThrow(SchemaValidationError);
  });
});
