import type { JSONSchema7 } from 'json-schema';
import { describe, it, expect, vi } from 'vitest';
import { isStandardSchemaWithJSON } from '../standard-schema';
import { toStandardSchema } from './json-schema';
import type { JsonSchemaAdapterOptions } from './json-schema';
import { getLoadedInterpreter, toIssues } from './json-schema-interpreter';

describe('json-schema standard-schema adapter', () => {
  describe('toStandardSchema', () => {
    it('should wrap a JSON Schema with StandardSchemaV1 interface', () => {
      const jsonSchema: JSONSchema7 = {
        type: 'object',
        properties: {
          name: { type: 'string' },
          age: { type: 'number' },
        },
        required: ['name', 'age'],
      };

      const standardSchema = toStandardSchema(jsonSchema);

      // Should have ~standard property
      expect('~standard' in standardSchema).toBe(true);
      expect(standardSchema['~standard'].version).toBe(1);
      expect(standardSchema['~standard'].vendor).toBe('json-schema');
    });

    it('should validate data correctly', async () => {
      const jsonSchema: JSONSchema7 = {
        type: 'object',
        properties: {
          name: { type: 'string' },
          age: { type: 'number', minimum: 0 },
        },
        required: ['name', 'age'],
      };

      const standardSchema = toStandardSchema<{ name: string; age: number }>(jsonSchema);

      // Test valid data
      const validResult = await standardSchema['~standard'].validate({ name: 'John', age: 30 });
      expect(validResult).toEqual({ value: { name: 'John', age: 30 } });

      // Test invalid data - missing required field
      const invalidResult = await standardSchema['~standard'].validate({ name: 'John' });
      expect('issues' in invalidResult).toBe(true);
      if ('issues' in invalidResult && invalidResult.issues) {
        expect(invalidResult.issues.length).toBeGreaterThan(0);
      }
    });

    it('should have jsonSchema converter', () => {
      const jsonSchema: JSONSchema7 = {
        type: 'object',
        properties: {
          name: { type: 'string' },
        },
      };

      const standardSchema = toStandardSchema(jsonSchema);

      // Should have jsonSchema property
      expect('jsonSchema' in standardSchema['~standard']).toBe(true);
      expect(typeof standardSchema['~standard'].jsonSchema.input).toBe('function');
      expect(typeof standardSchema['~standard'].jsonSchema.output).toBe('function');
    });

    it('should return JSON Schema with draft-07 target', () => {
      const jsonSchema: JSONSchema7 = {
        type: 'object',
        properties: {
          name: { type: 'string' },
          age: { type: 'number' },
        },
      };

      const standardSchema = toStandardSchema(jsonSchema);
      const outputSchema = standardSchema['~standard'].jsonSchema.output({ target: 'draft-07' });

      expect(outputSchema.type).toBe('object');
      expect(outputSchema.properties).toBeDefined();
      expect(outputSchema.$schema).toBe('http://json-schema.org/draft-07/schema#');
      expect(outputSchema).toMatchSnapshot();
    });

    it('should return JSON Schema with draft-2020-12 target', () => {
      const jsonSchema: JSONSchema7 = {
        type: 'string',
      };

      const standardSchema = toStandardSchema(jsonSchema);
      const outputSchema = standardSchema['~standard'].jsonSchema.output({ target: 'draft-2020-12' });

      expect(outputSchema.type).toBe('string');
      expect(outputSchema.$schema).toBe('https://json-schema.org/draft/2020-12/schema');
      expect(outputSchema).toMatchSnapshot();
    });

    it('should return JSON Schema with openapi-3.0 target (no $schema)', () => {
      const jsonSchema: JSONSchema7 = {
        type: 'string',
      };

      const standardSchema = toStandardSchema(jsonSchema);
      const outputSchema = standardSchema['~standard'].jsonSchema.output({ target: 'openapi-3.0' });

      expect(outputSchema.type).toBe('string');
      // OpenAPI 3.0 doesn't use $schema
      expect(outputSchema.$schema).toBeUndefined();
      expect(outputSchema).toMatchSnapshot();
    });

    it('should not overwrite existing $schema', () => {
      const jsonSchema: JSONSchema7 = {
        $schema: 'http://custom-schema.org/schema#',
        type: 'string',
      };

      const standardSchema = toStandardSchema(jsonSchema);
      const outputSchema = standardSchema['~standard'].jsonSchema.output({ target: 'draft-07' });

      expect(outputSchema.$schema).toBe('http://custom-schema.org/schema#');
      expect(outputSchema).toMatchSnapshot();
    });

    it('should handle nested object schemas', () => {
      const jsonSchema: JSONSchema7 = {
        type: 'object',
        properties: {
          user: {
            type: 'object',
            properties: {
              name: { type: 'string' },
              email: { type: 'string', format: 'email' },
            },
            required: ['name'],
          },
          tags: {
            type: 'array',
            items: { type: 'string' },
          },
        },
        required: ['user'],
      };

      const standardSchema = toStandardSchema(jsonSchema);
      const outputSchema = standardSchema['~standard'].jsonSchema.output({ target: 'draft-07' });

      expect(outputSchema.type).toBe('object');
      expect((outputSchema.properties as any).user.type).toBe('object');
      expect((outputSchema.properties as any).tags.type).toBe('array');
      expect(outputSchema).toMatchSnapshot();
    });

    it('should handle array schemas', () => {
      const jsonSchema: JSONSchema7 = {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            id: { type: 'number' },
          },
          required: ['id'],
        },
        minItems: 1,
      };

      const standardSchema = toStandardSchema(jsonSchema);
      const outputSchema = standardSchema['~standard'].jsonSchema.output({ target: 'draft-07' });

      expect(outputSchema.type).toBe('array');
      expect(outputSchema.minItems).toBe(1);
    });

    it('should handle enum schemas', () => {
      const jsonSchema: JSONSchema7 = {
        type: 'string',
        enum: ['red', 'green', 'blue'],
      };

      const standardSchema = toStandardSchema(jsonSchema);
      const outputSchema = standardSchema['~standard'].jsonSchema.output({ target: 'draft-07' });

      expect(outputSchema.type).toBe('string');
      expect(outputSchema.enum).toEqual(['red', 'green', 'blue']);
    });

    it('should validate enum values correctly', async () => {
      const jsonSchema: JSONSchema7 = {
        type: 'string',
        enum: ['red', 'green', 'blue'],
      };

      const standardSchema = toStandardSchema<'red' | 'green' | 'blue'>(jsonSchema);

      const validResult = await standardSchema['~standard'].validate('red');
      expect(validResult).toEqual({ value: 'red' });

      const invalidResult = await standardSchema['~standard'].validate('yellow');
      expect('issues' in invalidResult).toBe(true);
    });

    it('should preserve recursive $ref schemas when converting output JSON Schema', () => {
      const jsonSchema = {
        type: 'object',
        properties: {
          root: { $ref: '#/$defs/node' },
        },
        required: ['root'],
        $defs: {
          node: {
            type: 'object',
            properties: {
              name: { type: 'string' },
              children: {
                type: 'array',
                items: { $ref: '#/$defs/node' },
              },
            },
            required: ['name'],
          },
        },
      } as JSONSchema7 & {
        properties: {
          root: { $ref: string };
        };
        $defs: {
          node: {
            properties: {
              children: {
                items: { $ref: string };
              };
            };
          };
        };
      };

      const standardSchema = toStandardSchema(jsonSchema);
      const outputSchema = standardSchema['~standard'].jsonSchema.output({
        target: 'draft-07',
      }) as unknown as typeof jsonSchema & {
        $schema?: string;
      };

      expect(outputSchema.$schema).toBe('http://json-schema.org/draft-07/schema#');
      expect(outputSchema.properties.root).toEqual({ $ref: '#/$defs/node' });
      expect(outputSchema.$defs.node.properties.children.items).toEqual({ $ref: '#/$defs/node' });
    });

    it('should expose getSchema method', () => {
      const jsonSchema: JSONSchema7 = {
        type: 'string',
      };

      const standardSchema = toStandardSchema(jsonSchema);

      expect(standardSchema.getSchema()).toEqual(jsonSchema);
    });
  });

  describe('draft 2020-12 schema support', () => {
    it('should validate correctly when $schema is draft 2020-12', async () => {
      const jsonSchema = {
        $schema: 'https://json-schema.org/draft/2020-12/schema',
        type: 'object' as const,
        properties: {
          url: { type: 'string' as const },
          formats: {
            type: 'array' as const,
            items: { type: 'string' as const },
          },
        },
        required: ['url'],
      };

      const standardSchema = toStandardSchema(jsonSchema);

      // Valid input should pass
      const validResult = await standardSchema['~standard'].validate({
        url: 'https://example.com',
        formats: ['markdown'],
      });
      expect('value' in validResult).toBe(true);

      // Invalid input should fail
      const invalidResult = await standardSchema['~standard'].validate({
        formats: ['markdown'],
        // missing required 'url'
      });
      expect('issues' in invalidResult).toBe(true);
      if ('issues' in invalidResult && invalidResult.issues) {
        expect(invalidResult.issues.length).toBeGreaterThan(0);
      }
    });
  });

  describe('format keywords', () => {
    const validate = (schema: JSONSchema7, value: unknown, options?: JsonSchemaAdapterOptions) =>
      toStandardSchema(schema, options)['~standard'].validate(value);

    const datedSchema = (dialect?: string): JSONSchema7 => ({
      ...(dialect ? { $schema: dialect } : {}),
      type: 'object',
      properties: {
        email: { type: 'string', format: 'email' },
        at: { type: 'string', format: 'date-time' },
      },
      required: ['email', 'at'],
    });

    const dialects: [string, string | undefined][] = [
      ['draft-07', undefined],
      ['draft 2020-12', 'https://json-schema.org/draft/2020-12/schema'],
    ];

    it.each(dialects)('enforces standard formats for %s schemas', async (_name, dialect) => {
      const schema = datedSchema(dialect);

      const valid = await validate(schema, { email: 'ada@example.com', at: '2026-11-05T10:00:00Z' });
      expect(valid.issues).toBeUndefined();

      const invalidEmail = await validate(schema, { email: 'not-an-email', at: '2026-11-05T10:00:00Z' });
      expect(invalidEmail.issues?.[0]?.message).toContain('email');

      // ajv-formats requires a timezone offset for date-time
      const invalidDate = await validate(schema, { email: 'ada@example.com', at: 'tomorrow' });
      expect(invalidDate.issues?.[0]?.message).toContain('date-time');
    });

    it('keeps format definitions passed through ajvOptions', async () => {
      const schema: JSONSchema7 = {
        type: 'object',
        properties: {
          email: { type: 'string', format: 'email' },
          slug: { type: 'string', format: 'slug' },
        },
        required: ['email', 'slug'],
      };
      const options: JsonSchemaAdapterOptions = {
        ajvOptions: { formats: { email: /@mastra\.ai$/, slug: /^[a-z-]+$/ } },
      };

      const valid = await validate(schema, { email: 'ada@mastra.ai', slug: 'launch-board' }, options);
      expect(valid.issues).toBeUndefined();

      const invalidEmail = await validate(schema, { email: 'ada@example.com', slug: 'launch-board' }, options);
      expect(invalidEmail.issues?.[0]?.message).toContain('email');

      const invalidSlug = await validate(schema, { email: 'ada@mastra.ai', slug: 'Launch Board' }, options);
      expect(invalidSlug.issues?.[0]?.message).toContain('slug');
    });

    it('does not warn about registered formats', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

      try {
        const result = await validate(datedSchema(), { email: 'ada@example.com', at: '2026-11-05T10:00:00Z' });

        expect(result.issues).toBeUndefined();
        expect(warn.mock.calls.flat().join(' ')).not.toContain('unknown format');
      } finally {
        warn.mockRestore();
      }
    });

    it('allows disabling format validation through ajvOptions', async () => {
      const result = await validate(
        datedSchema(),
        { email: 'not-an-email', at: 'tomorrow' },
        { ajvOptions: { validateFormats: false } },
      );

      expect(result.issues).toBeUndefined();
    });
  });

  describe('isStandardSchemaWithJSON', () => {
    it('should return true for JSON Schema wrapped schemas', () => {
      const jsonSchema: JSONSchema7 = { type: 'string' };
      const wrapper = toStandardSchema(jsonSchema);

      expect(isStandardSchemaWithJSON(wrapper)).toBe(true);
    });

    it('should return false for non-json-schema vendors', () => {
      // Mock a standard schema with different vendor
      const mockSchema = {
        '~standard': {
          version: 1,
          vendor: 'other-vendor',
        },
      };

      expect(isStandardSchemaWithJSON(mockSchema)).toBe(false);
    });

    it('should return false for non-schema values', () => {
      expect(isStandardSchemaWithJSON(null)).toBe(false);
      expect(isStandardSchemaWithJSON(undefined)).toBe(false);
      expect(isStandardSchemaWithJSON({})).toBe(false);
    });
  });
});

// Cloudflare Workers forbid the code generation Ajv compiles with, so there the adapter falls back to
// @cfworker/json-schema (covered in deployers/cloudflare/src/workerd-json-schema-validation.test.ts).
// Where code generation works, as in Node, Ajv must stay the validator.
describe('validator choice in Node', () => {
  it('keeps validating with Ajv and never loads the interpreter', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      // The interpreter accepts both of these; Ajv rejects them.
      const multipleOf = await toStandardSchema({ type: 'number', multipleOf: 0.1 })['~standard'].validate(0.3);
      expect(multipleOf.issues?.[0]?.message).toBe('must be multiple of 0.1');
      const email = await toStandardSchema({ type: 'string', format: 'email' })['~standard'].validate('a@b');
      expect(email.issues?.[0]?.message).toBe('must match format "email"');

      const withOptions = toStandardSchema(
        { type: 'string', format: 'even' },
        { ajvOptions: { formats: { even: /^\d*[02468]$/ } } },
      );
      expect((await withOptions['~standard'].validate('3')).issues?.[0]?.message).toBe('must match format "even"');
      expect(withOptions.getAjv().constructor.name).toBe('Ajv');

      expect(warn).not.toHaveBeenCalled();
      expect(getLoadedInterpreter()).toBeUndefined();
    } finally {
      warn.mockRestore();
    }
  });
});

describe('interpreter issues', () => {
  it('reports the most specific errors with Standard Schema paths', () => {
    expect(
      toIssues([
        {
          keyword: 'properties',
          keywordLocation: '#/properties',
          instanceLocation: '#',
          error: 'Property "a/b" does not match schema.',
        },
        {
          keyword: 'items',
          keywordLocation: '#/properties/a~1b/items',
          instanceLocation: '#/a~1b',
          error: 'Items did not match schema.',
        },
        {
          keyword: 'type',
          keywordLocation: '#/properties/a~1b/items/type',
          instanceLocation: '#/a~1b/0',
          error: 'Instance type "string" is invalid. Expected "number".',
        },
        {
          keyword: 'additionalProperties',
          keywordLocation: '#/additionalProperties',
          instanceLocation: '#',
          error: 'Property "x y" does not match additional properties schema.',
        },
        { keyword: 'false', keywordLocation: '#/x%20y', instanceLocation: '#/x%20y', error: 'False boolean schema.' },
      ]),
    ).toEqual([
      { message: 'Instance type "string" is invalid. Expected "number".', path: ['a/b', 0] },
      { message: 'Property "x y" does not match additional properties schema.', path: [] },
    ]);
  });
});

describe('interpreter fallback with the real @cfworker/json-schema', () => {
  const schema: JSONSchema7 = {
    type: 'object',
    properties: {
      tags: { type: 'array', items: { type: 'number' } },
      id: { anyOf: [{ type: 'string' }, { type: 'number' }] },
    },
    required: ['id'],
    additionalProperties: false,
  };

  it('maps real interpreter errors through toIssues', async () => {
    const { Validator } = await import('@cfworker/json-schema');
    const result = new Validator(schema as Record<string, unknown>, '7', false).validate({
      tags: [1, 'two'],
      id: true,
      extra: 1,
    });
    expect(result.valid).toBe(false);
    const issues = toIssues(result.errors);
    expect(issues.map(issue => issue.path)).toEqual(expect.arrayContaining([['tags', 1], ['id'], []]));
    expect(issues.find(issue => issue.path?.[0] === 'tags')?.message).toMatch(/Expected "number"/);
  });

  it('validates with the interpreter when Ajv cannot compile', async () => {
    // The code-generation flag is process-wide, so use fresh modules and drop them afterwards.
    vi.resetModules();
    const { Ajv } = await import('ajv');
    const compile = vi.spyOn(Object.getPrototypeOf(Ajv.prototype), 'compile').mockImplementation(() => {
      throw new EvalError('Code generation from strings disallowed for this context');
    });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const { toStandardSchema: freshToStandardSchema } = await import('./json-schema');
      const standard = freshToStandardSchema(schema)['~standard'];

      expect(await standard.validate({ tags: [1, 2], id: 'a' })).toEqual({ value: { tags: [1, 2], id: 'a' } });
      const invalid = await standard.validate({ tags: [1, 'two'], id: true, extra: 1 });
      expect(invalid.issues?.map(issue => issue.path)).toEqual(expect.arrayContaining([['tags', 1], ['id'], []]));
      expect(compile).toHaveBeenCalled();
    } finally {
      compile.mockRestore();
      warn.mockRestore();
      vi.resetModules();
    }
  });
});

describe('interpreter load failure', () => {
  it('returns a validation issue instead of rejecting', async () => {
    // The interpreter reads `self.location` at import time, which throws in some browser worker locations.
    vi.resetModules();
    vi.doMock('@cfworker/json-schema', () => {
      throw new Error('self.location is not available');
    });
    try {
      const interpreter = await import('./json-schema-interpreter');
      const adapter = await import('./json-schema');
      interpreter.markCodeGenerationUnavailable();

      const result = await adapter.toStandardSchema({ type: 'string' })['~standard'].validate('ok');
      expect(result.issues).toHaveLength(1);
      expect(result.issues?.[0]?.message).toMatch(/^Schema validation error: /);

      // The failed import isn't cached: once the interpreter loads, validation works again.
      vi.doUnmock('@cfworker/json-schema');
      expect(await adapter.toStandardSchema({ type: 'string' })['~standard'].validate('ok')).toEqual({ value: 'ok' });
    } finally {
      vi.doUnmock('@cfworker/json-schema');
      vi.resetModules();
    }
  });
});
