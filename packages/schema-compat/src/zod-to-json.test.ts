import Ajv from 'ajv';
import type { JSONSchema7 } from 'json-schema';
import { describe, it, expect } from 'vitest';
import { z } from 'zod';
import { zodToJsonSchema, ensureAllPropertiesRequired, prepareJsonSchemaForOpenAIStrictMode } from './zod-to-json';

/**
 * Shared test suite for zodToJsonSchema that runs with both Zod v3 and v4.
 * The caller passes the zod instance to use for the tests.
 *
 * @param z - The zod instance (either v3 or v4)
 */

// Detect if we're running with Zod v4 (v4 has _zod property on schema instances)
const isZodV4 = '_zod' in z.string();

/**
 * Creates a z.record() schema that works with both Zod v3 and v4.
 * - Zod v4: z.record(keyType, valueType) - requires both key and value types
 * - Zod v3: z.record(valueType) - only takes value type (keys are implicitly strings)
 *
 * @param valueType - The Zod type for record values
 * @returns A z.record() schema compatible with the current Zod version
 */
function createRecord<T extends z.ZodTypeAny>(valueType: T) {
  if (isZodV4) {
    return z.record(z.string(), valueType);
  }
  // @ts-expect-error - zod v3 does not support record with key and value types
  return z.record(valueType);
}

describe('zodToJsonSchema', () => {
  describe('z.record() compatibility', () => {
    it('should convert schema with z.record() fields', () => {
      const schema = z.object({
        name: z.string(),
        variables: createRecord(z.string()).optional(),
      });

      const result = zodToJsonSchema(schema);

      expect(result).toBeDefined();
      expect(result.type).toBe('object');
      expect(result.properties).toHaveProperty('name');
      expect(result.properties).toHaveProperty('variables');
    });

    it('should handle nested z.record() in complex schemas', () => {
      const schema = z.object({
        dependencies: createRecord(z.string()).optional(),
        devDependencies: createRecord(z.string()).optional(),
        scripts: createRecord(z.string()).optional(),
      });

      const result = zodToJsonSchema(schema);

      expect(result).toBeDefined();
      expect(result.type).toBe('object');
      expect(result.properties).toHaveProperty('dependencies');
      expect(result.properties).toHaveProperty('devDependencies');
      expect(result.properties).toHaveProperty('scripts');
    });

    it('should handle standalone z.record()', () => {
      const schema = createRecord(z.string());

      const result = zodToJsonSchema(schema);

      expect(result).toBeDefined();
      expect(result.type).toBe('object');
    });

    it('should handle z.record() with complex value types', () => {
      const schema = createRecord(
        z.object({
          value: z.string(),
          count: z.number(),
        }),
      );

      const result = zodToJsonSchema(schema);

      expect(result).toBeDefined();
      expect(result.type).toBe('object');
    });

    it('should produce valid JSON Schema output for z.record()', () => {
      const schema = z.object({
        metadata: createRecord(z.union([z.string(), z.number(), z.boolean()])),
      });

      const result = zodToJsonSchema(schema);

      expect(result).toBeDefined();
      expect(result.type).toBe('object');
      expect(result.properties).toHaveProperty('metadata');

      // Verify the record field has valid JSON Schema structure
      const metadataSchema = result.properties!.metadata as any;
      expect(metadataSchema).toBeDefined();
      expect(['object', 'additionalProperties', 'patternProperties'].some(key => key in metadataSchema)).toBe(true);
    });

    it('should handle z.record() with two arguments (key and value schemas)', () => {
      const schema = z.record(z.string(), z.number());

      const result = zodToJsonSchema(schema);

      expect(result).toBeDefined();
      expect(result.type).toBe('object');
      expect(result).toHaveProperty('additionalProperties');

      // Value type should be number
      const valueSchema = result.additionalProperties as any;
      expect(valueSchema.type).toBe('number');
    });

    it('should handle z.record() with enum keys and complex values', () => {
      const schema = z.record(
        z.enum(['admin', 'user', 'guest']),
        z.object({
          permissions: z.array(z.string()),
          level: z.number(),
        }),
      );

      const result = zodToJsonSchema(schema);

      expect(result).toBeDefined();
      expect(result.type).toBe('object');
    });

    it('should handle z.record() with two args in optional fields', () => {
      const schema = z.object({
        scores: z.record(z.string(), z.number()).optional(),
        metadata: z.record(z.string(), z.string()).optional(),
      });

      const result = zodToJsonSchema(schema);

      expect(result).toBeDefined();
      expect(result.type).toBe('object');
      expect(result.properties).toHaveProperty('scores');
      expect(result.properties).toHaveProperty('metadata');
    });
  });

  describe('real-world failing schemas from agent-builder', () => {
    it('should convert AgentBuilderInputSchema', () => {
      // From packages/agent-builder/src/types.ts line 103-109
      const AgentBuilderInputSchema = z.object({
        repo: z.string().describe('Git URL or local path of the template repo'),
        ref: z.string().optional().describe('Tag/branch/commit to checkout (defaults to main/master)'),
        slug: z.string().optional().describe('Slug for branch/scripts; defaults to inferred from repo'),
        targetPath: z.string().optional().describe('Project path to merge into; defaults to current directory'),
        variables: createRecord(z.string()).optional().describe('Environment variables to set in .env file'),
      });

      const result = zodToJsonSchema(AgentBuilderInputSchema);

      expect(result).toBeDefined();
      expect(result.type).toBe('object');
      expect(result.properties).toHaveProperty('repo');
      expect(result.properties).toHaveProperty('variables');
      expect(result.required).toContain('repo');
    });

    it('should convert PackageAnalysisSchema', () => {
      // From packages/agent-builder/src/types.ts line 248-258
      const PackageAnalysisSchema = z.object({
        name: z.string().optional(),
        version: z.string().optional(),
        description: z.string().optional(),
        dependencies: createRecord(z.string()).optional(),
        devDependencies: createRecord(z.string()).optional(),
        peerDependencies: createRecord(z.string()).optional(),
        scripts: createRecord(z.string()).optional(),
        success: z.boolean().optional(),
        error: z.string().optional(),
      });

      const result = zodToJsonSchema(PackageAnalysisSchema);

      expect(result).toBeDefined();
      expect(result.type).toBe('object');
      expect(result.properties).toHaveProperty('dependencies');
      expect(result.properties).toHaveProperty('devDependencies');
      expect(result.properties).toHaveProperty('peerDependencies');
      expect(result.properties).toHaveProperty('scripts');
    });

    it('should convert PackageMergeInputSchema with nested PackageAnalysisSchema', () => {
      // From packages/agent-builder/src/types.ts line 275-280
      const PackageAnalysisSchema = z.object({
        name: z.string().optional(),
        dependencies: createRecord(z.string()).optional(),
        devDependencies: createRecord(z.string()).optional(),
      });

      const PackageMergeInputSchema = z.object({
        commitSha: z.string(),
        slug: z.string(),
        targetPath: z.string().optional(),
        packageInfo: PackageAnalysisSchema,
      });

      const result = zodToJsonSchema(PackageMergeInputSchema);

      expect(result).toBeDefined();
      expect(result.type).toBe('object');
      expect(result.properties).toHaveProperty('packageInfo');
      expect(result.required).toContain('commitSha');
      expect(result.required).toContain('slug');
      expect(result.required).toContain('packageInfo');
    });

    it('should convert FileCopyInputSchema', () => {
      // From packages/agent-builder/src/types.ts line 138-145
      const TemplateUnitSchema = z.object({
        kind: z.enum(['mcp-server', 'tool', 'workflow', 'agent', 'integration', 'network', 'other']),
        id: z.string(),
        file: z.string(),
      });

      const FileCopyInputSchema = z.object({
        orderedUnits: z.array(TemplateUnitSchema),
        templateDir: z.string(),
        commitSha: z.string(),
        slug: z.string(),
        targetPath: z.string().optional(),
        variables: createRecord(z.string()).optional(),
      });

      const result = zodToJsonSchema(FileCopyInputSchema);

      expect(result).toBeDefined();
      expect(result.type).toBe('object');
      expect(result.properties).toHaveProperty('orderedUnits');
      expect(result.properties).toHaveProperty('variables');
      expect(result.required).toContain('orderedUnits');
    });
  });

  describe('edge cases', () => {
    it('should handle nested z.record() (record of records)', () => {
      const schema = z.record(createRecord(z.string()));

      const result = zodToJsonSchema(schema);

      expect(result).toBeDefined();
      expect(result.type).toBe('object');
    });

    it('should handle z.record() in array', () => {
      const schema = z.array(createRecord(z.string()));

      const result = zodToJsonSchema(schema);

      expect(result).toBeDefined();
      expect(result.type).toBe('array');
      expect(result.items).toBeDefined();
    });

    it('should handle z.record() in union', () => {
      const schema = z.union([z.string(), createRecord(z.string())]);

      const result = zodToJsonSchema(schema);

      expect(result).toBeDefined();
      // Union could be represented as anyOf or oneOf
      expect(result.anyOf || result.oneOf).toBeDefined();
    });

    it('should handle empty object with potential for records', () => {
      const schema = z.object({
        data: createRecord(z.any()).optional(),
      });

      const result = zodToJsonSchema(schema);

      expect(result).toBeDefined();
      expect(result.type).toBe('object');
    });

    it('should handle z.record() with .nullable()', () => {
      const schema = z.object({
        config: createRecord(z.string()).nullable(),
      });

      const result = zodToJsonSchema(schema);

      expect(result).toBeDefined();
      expect(result.type).toBe('object');
      expect(result.properties).toHaveProperty('config');
    });

    it('should handle z.record() with .default()', () => {
      const schema = z.object({
        settings: createRecord(z.string()).default({}),
      });

      const result = zodToJsonSchema(schema);

      expect(result).toBeDefined();
      expect(result.type).toBe('object');
      expect(result.properties).toHaveProperty('settings');
    });

    it('should handle mixed one-arg and two-arg records in same schema', () => {
      const schema = z.object({
        // One-arg form (string values)
        metadata: createRecord(z.string()),
        // Two-arg form (number values with explicit string keys)
        scores: z.record(z.string(), z.number()),
        // Two-arg with enum keys
        roles: z.record(z.enum(['admin', 'user']), z.boolean()).optional(),
      });

      const result = zodToJsonSchema(schema);

      expect(result).toBeDefined();
      expect(result.type).toBe('object');
      expect(result.properties).toHaveProperty('metadata');
      expect(result.properties).toHaveProperty('scores');
      expect(result.properties).toHaveProperty('roles');
    });

    it('should handle z.record() with .nullish()', () => {
      const schema = z.object({
        extra: createRecord(z.string()).nullish(),
      });

      const result = zodToJsonSchema(schema);

      expect(result).toBeDefined();
      expect(result.type).toBe('object');
      expect(result.properties).toHaveProperty('extra');
    });

    it('should handle z.record() with .catch()', () => {
      const schema = z.object({
        config: createRecord(z.string()).catch({}),
      });

      const result = zodToJsonSchema(schema);

      expect(result).toBeDefined();
      expect(result.type).toBe('object');
      expect(result.properties).toHaveProperty('config');
    });

    it('should handle z.record() with date values', () => {
      const schema = z.object({
        timestamps: createRecord(z.date()),
      });

      const result = zodToJsonSchema(schema);

      expect(result).toBeDefined();
      expect(result.type).toBe('object');
      expect(result.properties).toHaveProperty('timestamps');

      // The record's values should be dates (converted to string with date-time format)
      const timestampsSchema = result.properties!.timestamps as any;
      expect(timestampsSchema).toBeDefined();

      // Verify the additionalProperties (record values) are properly typed as date-time strings
      const additionalProps = timestampsSchema.additionalProperties as any;
      expect(additionalProps).toBeDefined();
      expect(additionalProps.type).toBe('string');
      expect(additionalProps.format).toBe('date-time');
    });

    it('should handle deeply nested optional records', () => {
      const schema = z.object({
        level1: z
          .object({
            level2: z
              .object({
                level3: z
                  .object({
                    data: createRecord(z.string()).optional(),
                  })
                  .optional(),
              })
              .optional(),
          })
          .optional(),
      });

      const result = zodToJsonSchema(schema);

      expect(result).toBeDefined();
      expect(result.type).toBe('object');
      expect(result.properties).toHaveProperty('level1');
    });

    it('should handle z.record() with .describe()', () => {
      const schema = z.object({
        metadata: createRecord(z.string()).describe('User metadata fields'),
      });

      const result = zodToJsonSchema(schema);

      expect(result).toBeDefined();
      expect(result.type).toBe('object');
      expect(result.properties).toHaveProperty('metadata');
    });

    it('should handle z.record() with literal union values', () => {
      const schema = createRecord(z.union([z.literal('active'), z.literal('inactive')]));

      const result = zodToJsonSchema(schema);

      expect(result).toBeDefined();
      expect(result.type).toBe('object');
    });

    it('should handle intersection with z.record()', () => {
      const baseSchema = z.object({
        name: z.string(),
      });

      const extendedSchema = z.object({
        metadata: createRecord(z.string()),
      });

      const schema = z.intersection(baseSchema, extendedSchema);

      const result = zodToJsonSchema(schema);

      expect(result).toBeDefined();
      // Intersection could be represented as allOf or merged object
      expect(result.allOf || result.type === 'object').toBeTruthy();
    });

    it('should handle lazy/recursive schemas with records', () => {
      const nodeSchema: any = z.lazy(() =>
        z.object({
          value: z.string(),
          children: createRecord(nodeSchema),
        }),
      );

      const result = zodToJsonSchema(nodeSchema);

      expect(result).toBeDefined();
      // Lazy schemas might use $ref or be inlined
      expect(result).toBeDefined();
    });
  });

  describe('date handling', () => {
    it('should convert z.date() to string with date-time format', () => {
      const schema = z.object({
        createdAt: z.date(),
      });

      const result = zodToJsonSchema(schema);

      expect(result).toBeDefined();
      expect(result.properties?.createdAt).toMatchObject({
        type: 'string',
        format: 'date-time',
      });
    });

    it('should handle dates in schemas with z.record()', () => {
      const schema = z.object({
        createdAt: z.date(),
        metadata: createRecord(z.string()),
      });

      const result = zodToJsonSchema(schema);

      expect(result).toBeDefined();
      expect(result.properties?.createdAt).toMatchObject({
        type: 'string',
        format: 'date-time',
      });
      expect(result.properties).toHaveProperty('metadata');
    });
  });

  describe('basic schema types', () => {
    it('should handle simple object schema', () => {
      const schema = z.object({
        name: z.string(),
        age: z.number(),
        active: z.boolean(),
      });

      const result = zodToJsonSchema(schema);

      expect(result).toBeDefined();
      expect(result.type).toBe('object');
      expect(result.properties).toHaveProperty('name');
      expect(result.properties).toHaveProperty('age');
      expect(result.properties).toHaveProperty('active');
    });

    it('should handle optional fields', () => {
      const schema = z.object({
        required: z.string(),
        optional: z.string().optional(),
      });

      const result = zodToJsonSchema(schema);

      expect(result).toBeDefined();
      expect(result.required).toContain('required');
      expect(result.required).not.toContain('optional');
    });

    it('should handle arrays', () => {
      const schema = z.array(z.string());

      const result = zodToJsonSchema(schema);

      expect(result).toBeDefined();
      expect(result.type).toBe('array');
      expect(result.items).toBeDefined();
    });

    it('should handle enums', () => {
      const schema = z.enum(['light', 'dark', 'auto']);

      const result = zodToJsonSchema(schema);

      expect(result).toBeDefined();
      expect(result.enum).toEqual(['light', 'dark', 'auto']);
    });
  });

  describe('different targets and strategies', () => {
    it('should handle openApi3 target', () => {
      const schema = z.object({
        name: z.string(),
        metadata: createRecord(z.string()),
      });

      const result = zodToJsonSchema(schema, 'openApi3');

      expect(result).toBeDefined();
      expect(result.type).toBe('object');
    });
  });

  // https://github.com/mastra-ai/mastra/issues/32467
  describe('reference strategies for reused subschemas', () => {
    // A trip planner reuses one location schema for both ends of the trip.
    const location = z.object({ city: z.string(), country: z.enum(['FR', 'IT']).nullable() });
    const trip = z.object({ origin: location, destination: location.optional() });

    function compile(json: JSONSchema7) {
      const { $schema: _ignored, ...rest } = json as Record<string, unknown>;
      return new Ajv({ strict: false }).compile(rest);
    }

    function definitionsOf(json: JSONSchema7): Record<string, JSONSchema7> {
      const record = json as Record<string, unknown>;
      return (record.$defs ?? record.definitions ?? {}) as Record<string, JSONSchema7>;
    }

    // Zod v3 (zod-to-json-schema) emits a relative pointer for 'relative' and `{}` for 'seen',
    // neither of which a validator can resolve, so only 'root' is a meaningful v3 control.
    const refStrategies = isZodV4 ? (['root', 'relative', 'seen'] as const) : (['root'] as const);

    it.each(refStrategies)('emits $ref for a reused subschema with %s', strategy => {
      const result = zodToJsonSchema(trip, 'jsonSchema7', strategy);
      const inline = zodToJsonSchema(trip, 'jsonSchema7', 'none');

      expect(JSON.stringify(result)).toContain('"$ref"');
      expect(result).not.toEqual(inline);

      // The referenced schema still validates the same data as the inline one.
      const validate = compile(result);
      expect(validate({ origin: { city: 'Paris', country: 'FR' } })).toBe(true);
      expect(validate({ origin: { city: 'Paris', country: null }, destination: { city: 'Rome', country: null } })).toBe(
        true,
      );
      expect(validate({ origin: { city: 'Paris' } })).toBe(false);
      expect(validate({ origin: { city: 'Paris', country: 'FR' }, destination: { city: 1, country: null } })).toBe(
        false,
      );
    });

    it('keeps reused subschemas inline with none', () => {
      const result = zodToJsonSchema(trip, 'jsonSchema7', 'none');

      expect(JSON.stringify(result)).not.toContain('"$ref"');
      expect(Object.keys(definitionsOf(result))).toHaveLength(0);
      expect(result.properties?.origin).toMatchObject({ type: 'object', required: ['city', 'country'] });
    });

    it.skipIf(!isZodV4)('keeps reused subschemas inline when no strategy is passed (Zod v4)', () => {
      const result = zodToJsonSchema(trip);

      expect(JSON.stringify(result)).not.toContain('"$ref"');
      expect(result).toEqual(zodToJsonSchema(trip, 'jsonSchema7', 'none'));
    });

    // Only the Zod v4 path runs the nullable normalization; Zod v3 references the first
    // occurrence in place instead of hoisting into definitions.
    it.skipIf(!isZodV4)('normalizes nullable fields inside referenced definitions (Zod v4)', () => {
      const result = zodToJsonSchema(trip, 'jsonSchema7', 'root');
      const definitions = Object.values(definitionsOf(result));

      expect(definitions).toHaveLength(1);
      expect(definitions[0]?.properties?.country).toEqual({ type: ['string', 'null'], enum: ['FR', 'IT', null] });
      expect(JSON.stringify(result)).not.toContain('"anyOf"');
    });

    // Recursive schemas are hoisted into $defs even without a strategy.
    it.skipIf(!isZodV4)(
      'normalizes nullable fields inside recursive definitions when no strategy is passed (Zod v4)',
      () => {
        const category: any = z.object({
          name: z.string(),
          status: z.enum(['active', 'archived']).nullable(),
          get children() {
            return z.array(category).optional();
          },
        });
        const result = zodToJsonSchema(z.object({ root: category }));
        const definitions = Object.values(definitionsOf(result));

        expect(definitions).toHaveLength(1);
        expect(definitions[0]?.properties?.status).toEqual({
          type: ['string', 'null'],
          enum: ['active', 'archived', null],
        });
      },
    );
  });

  describe('fallback behavior', () => {
    it('should successfully convert schemas that might fail in Zod v4', () => {
      // This schema structure is known to cause issues in Zod v4's toJSONSchema
      const problematicSchema = z.object({
        repo: z.string(),
        variables: createRecord(z.string()).optional(),
        dependencies: createRecord(z.string()).optional(),
      });

      // Should not throw, even if v4 fails internally
      expect(() => zodToJsonSchema(problematicSchema)).not.toThrow();

      const result = zodToJsonSchema(problematicSchema);

      expect(result).toBeDefined();
      expect(result.type).toBe('object');
      expect(result.properties).toHaveProperty('repo');
      expect(result.properties).toHaveProperty('variables');
      expect(result.properties).toHaveProperty('dependencies');
    });

    it('should handle multiple z.record() fields without errors', () => {
      const schema = z.object({
        field1: createRecord(z.string()),
        field2: createRecord(z.number()),
        field3: createRecord(z.boolean()),
        field4: createRecord(z.any()),
      });

      expect(() => zodToJsonSchema(schema)).not.toThrow();

      const result = zodToJsonSchema(schema);

      expect(result).toBeDefined();
      expect(result.type).toBe('object');
      expect(Object.keys(result.properties || {}).length).toBe(4);
    });
  });

  // https://github.com/mastra-ai/mastra/issues/24516
  describe('nullable enum and literal', () => {
    function compile(schema: z.ZodTypeAny) {
      const json = zodToJsonSchema(schema) as Record<string, unknown>;
      delete json.$schema;
      return new Ajv({ strict: false }).compile(json);
    }

    it('keeps null valid for a nullable enum', () => {
      const schema = z.object({ color: z.enum(['red', 'blue']).nullable() });
      const validate = compile(schema);

      expect(schema.safeParse({ color: null }).success).toBe(true);
      expect(validate({ color: null })).toBe(true);
      expect(validate({ color: 'red' })).toBe(true);
      expect(validate({ color: 'green' })).toBe(false);
    });

    it('keeps null valid for a nullable literal', () => {
      const schema = z.object({ speed: z.literal('fast').nullable() });
      const validate = compile(schema);

      expect(schema.safeParse({ speed: null }).success).toBe(true);
      expect(validate({ speed: null })).toBe(true);
      expect(validate({ speed: 'fast' })).toBe(true);
      expect(validate({ speed: 'slow' })).toBe(false);
    });
  });
});

// =============================================================================
// ensureAllPropertiesRequired — unit tests
// =============================================================================

describe('ensureAllPropertiesRequired', () => {
  it('should add all properties to required array for object schemas', () => {
    const schema = zodToJsonSchema(
      z.object({
        isComplete: z.boolean(),
        completionReason: z.string(),
        finalResult: z.string().optional(),
      }),
    );

    // Before fix: finalResult should be in properties but NOT in required
    expect(schema.properties).toHaveProperty('finalResult');
    expect(schema.required).not.toContain('finalResult');

    const fixed = ensureAllPropertiesRequired(schema);

    // After fix: ALL properties should be in required
    expect(fixed.required).toContain('isComplete');
    expect(fixed.required).toContain('completionReason');
    expect(fixed.required).toContain('finalResult');
  });

  it('should handle the defaultCompletionSchema pattern', () => {
    const defaultCompletionSchema = z.object({
      isComplete: z.boolean().describe('Whether the task is complete'),
      completionReason: z.string().describe('Explanation of why the task is or is not complete'),
      finalResult: z.string().optional().describe('The final result text to return to the user'),
    });

    const schema = zodToJsonSchema(defaultCompletionSchema);
    const fixed = ensureAllPropertiesRequired(schema);

    expect(fixed.type).toBe('object');
    expect(fixed.required).toEqual(expect.arrayContaining(['isComplete', 'completionReason', 'finalResult']));
    expect(fixed.required).toHaveLength(3);
  });

  it('should recursively fix nested object schemas', () => {
    const schema = {
      type: 'object' as const,
      properties: {
        outer: {
          type: 'object' as const,
          properties: {
            required: { type: 'string' as const },
            optional: { type: ['string', 'null'] as const },
          },
          required: ['required'],
        },
      },
      required: [] as string[],
    };

    const fixed = ensureAllPropertiesRequired(schema);

    expect(fixed.required).toContain('outer');

    const outerProp = fixed.properties!.outer as any;
    expect(outerProp.required).toContain('required');
    expect(outerProp.required).toContain('optional');
  });

  it('should handle schemas without properties (no-op)', () => {
    const schema = { type: 'string' as const };
    const fixed = ensureAllPropertiesRequired(schema);
    expect(fixed).toEqual({ type: 'string' });
  });

  it('should handle null/non-object schemas', () => {
    expect(ensureAllPropertiesRequired(null as any)).toBeNull();
    expect(ensureAllPropertiesRequired(true as any)).toBe(true);
  });

  it('should handle schemas with items (arrays)', () => {
    const schema = {
      type: 'array' as const,
      items: {
        type: 'object' as const,
        properties: {
          name: { type: 'string' as const },
          age: { type: ['number', 'null'] as const },
        },
        required: ['name'],
      },
    };

    const fixed = ensureAllPropertiesRequired(schema);
    const items = fixed.items as any;
    expect(items.required).toContain('name');
    expect(items.required).toContain('age');
  });

  it('should handle anyOf/oneOf/allOf schemas', () => {
    const schema = {
      anyOf: [
        {
          type: 'object' as const,
          properties: {
            a: { type: 'string' as const },
            b: { type: ['string', 'null'] as const },
          },
          required: ['a'],
        },
      ],
    };

    const fixed = ensureAllPropertiesRequired(schema);
    const branch = (fixed.anyOf as any)[0];
    expect(branch.required).toContain('a');
    expect(branch.required).toContain('b');
  });

  describe.runIf(isZodV4)('transforms (io: input)', () => {
    it('describes the pre-transform input shape for transformed fields', () => {
      const schema = z.object({
        additionalData: z.string().transform(val => JSON.parse(val)),
      });

      const result = zodToJsonSchema(schema);
      const additionalData = (result.properties as any).additionalData;

      expect(additionalData.type).toBe('string');
    });
  });
});

// =============================================================================
// prepareJsonSchemaForOpenAIStrictMode — strict-mode keyword stripping
// =============================================================================

describe('prepareJsonSchemaForOpenAIStrictMode', () => {
  const UNSUPPORTED_KEYWORDS = [
    'uniqueItems',
    'minItems',
    'maxItems',
    'minLength',
    'maxLength',
    'pattern',
    'format',
    'minimum',
    'maximum',
    'exclusiveMinimum',
    'exclusiveMaximum',
    'multipleOf',
    'contains',
    'minContains',
    'maxContains',
    'minProperties',
    'maxProperties',
    'patternProperties',
    'propertyNames',
    'unevaluatedItems',
    'unevaluatedProperties',
    'allOf',
    'oneOf',
    'not',
    'if',
    'then',
    'else',
    'dependentRequired',
    'dependentSchemas',
  ];

  function collectLeakedKeywords(schema: any, path = '$'): string[] {
    const leaked: string[] = [];
    if (!schema || typeof schema !== 'object') return leaked;
    for (const key of Object.keys(schema)) {
      if (UNSUPPORTED_KEYWORDS.includes(key)) {
        leaked.push(`${path}.${key}`);
      }
      leaked.push(...collectLeakedKeywords(schema[key], `${path}.${key}`));
    }
    return leaked;
  }

  it('strips all strict-mode-unsupported keywords from the reproduction schema', () => {
    const schema: JSONSchema7 = {
      type: 'object',
      properties: {
        offered: {
          type: 'array',
          items: { type: 'string' },
          uniqueItems: true,
          minItems: 1,
          maxItems: 5,
        },
        name: {
          type: 'string',
          minLength: 1,
          maxLength: 80,
          pattern: '^[A-Z]',
        },
        qty: {
          type: 'integer',
          minimum: 1,
          maximum: 999,
        },
      },
    };

    const out = prepareJsonSchemaForOpenAIStrictMode(schema);

    expect(collectLeakedKeywords(out)).toEqual([]);
    // required + additionalProperties still enforced
    expect(out.additionalProperties).toBe(false);
    expect(out.required).toEqual(expect.arrayContaining(['offered', 'name', 'qty']));
  });

  it('folds array/uniqueness constraints into the description', () => {
    const schema: JSONSchema7 = {
      type: 'object',
      properties: {
        offered: {
          type: 'array',
          items: { type: 'string' },
          uniqueItems: true,
          minItems: 2,
          maxItems: 5,
        },
      },
    };

    const out = prepareJsonSchemaForOpenAIStrictMode(schema);
    const offered = (out.properties as any).offered;
    expect(offered.description).toContain('minimum length 2');
    expect(offered.description).toContain('maximum length 5');
    expect(offered.description).toContain('all items must be unique');
  });

  it('uses "exact length" when minItems equals maxItems', () => {
    const schema: JSONSchema7 = {
      type: 'array',
      items: { type: 'string' },
      minItems: 3,
      maxItems: 3,
    };

    const out = prepareJsonSchemaForOpenAIStrictMode(schema);
    expect(out.description).toContain('exact length 3');
  });

  it('folds string and number constraints into the description', () => {
    const schema: JSONSchema7 = {
      type: 'object',
      properties: {
        name: { type: 'string', minLength: 1, maxLength: 80, pattern: '^[A-Z]' },
        qty: { type: 'integer', minimum: 1, maximum: 999, multipleOf: 2 },
      },
    };

    const out = prepareJsonSchemaForOpenAIStrictMode(schema);
    const name = (out.properties as any).name;
    const qty = (out.properties as any).qty;
    expect(name.description).toContain('minimum length 1');
    expect(name.description).toContain('maximum length 80');
    expect(name.description).toContain('input must match this regex ^[A-Z]');
    expect(qty.description).toContain('greater than or equal to 1');
    expect(qty.description).toContain('lower than or equal to 999');
    expect(qty.description).toContain('multiple of 2');
  });

  it('preserves an existing description while appending constraints', () => {
    const schema: JSONSchema7 = {
      type: 'string',
      description: 'The user name',
      minLength: 1,
    };

    const out = prepareJsonSchemaForOpenAIStrictMode(schema);
    expect(out.description).toContain('The user name');
    expect(out.description).toContain('minimum length 1');
  });

  it('strips keywords nested in items, anyOf, oneOf, allOf and nested properties', () => {
    const schema: JSONSchema7 = {
      type: 'object',
      properties: {
        list: {
          type: 'array',
          items: { type: 'string', minLength: 2 },
        },
        choice: {
          anyOf: [
            { type: 'string', pattern: 'x' },
            { type: 'number', minimum: 0 },
          ],
        },
        combo: {
          oneOf: [{ type: 'string', maxLength: 4 }],
        },
        merged: {
          allOf: [{ type: 'object', properties: { inner: { type: 'string', minLength: 1 } } }],
        },
        nested: {
          type: 'object',
          properties: {
            deep: { type: 'string', maxLength: 10 },
          },
        },
      },
    };

    const out = prepareJsonSchemaForOpenAIStrictMode(schema);
    expect(collectLeakedKeywords(out)).toEqual([]);

    // Structure must be preserved (deleting subtrees must not satisfy the test) and
    // constraints must be folded into the corresponding node's description.
    const props = out.properties as any;
    expect(props.list.items.description).toContain('minimum length 2');
    expect(props.choice.anyOf[0].description).toContain('input must match this regex x');
    expect(props.choice.anyOf[1].description).toContain('greater than or equal to 0');
    // oneOf is converted to anyOf; allOf is merged into the containing node.
    expect(props.combo.oneOf).toBeUndefined();
    expect(props.combo.anyOf[0].description).toContain('maximum length 4');
    expect(props.merged.allOf).toBeUndefined();
    expect(props.merged.properties.inner.description).toContain('minimum length 1');
    expect(props.nested.properties.deep.description).toContain('maximum length 10');
  });

  it('strips and folds keywords inside $defs/definitions referenced schemas', () => {
    const schema = {
      type: 'object',
      properties: {
        primary: { $ref: '#/$defs/Item' },
        legacy: { $ref: '#/definitions/Legacy' },
      },
      $defs: {
        Item: {
          type: 'object',
          properties: {
            tags: { type: 'array', items: { type: 'string' }, uniqueItems: true, minItems: 1 },
          },
        },
      },
      definitions: {
        Legacy: {
          type: 'object',
          properties: {
            code: { type: 'string', pattern: '^[A-Z]+$' },
          },
        },
      },
    } as unknown as JSONSchema7;

    const out = prepareJsonSchemaForOpenAIStrictMode(schema);
    expect(collectLeakedKeywords(out)).toEqual([]);

    const item = (out as any).$defs.Item;
    expect(item.additionalProperties).toBe(false);
    expect(item.required).toEqual(expect.arrayContaining(['tags']));
    expect(item.properties.tags.description).toContain('minimum length 1');
    expect(item.properties.tags.description).toContain('all items must be unique');

    const legacy = (out as any).definitions.Legacy;
    expect(legacy.additionalProperties).toBe(false);
    expect(legacy.required).toEqual(expect.arrayContaining(['code']));
    expect(legacy.properties.code.description).toContain('input must match this regex ^[A-Z]+$');
  });

  it('merges allOf subschemas into the containing node', () => {
    const schema = {
      allOf: [
        { type: 'object', properties: { a: { type: 'string', minLength: 1 } } },
        { type: 'object', properties: { b: { type: 'number', minimum: 0 } } },
      ],
    } as unknown as JSONSchema7;

    const out = prepareJsonSchemaForOpenAIStrictMode(schema);
    expect(collectLeakedKeywords(out)).toEqual([]);
    expect((out as any).allOf).toBeUndefined();
    const props = out.properties as any;
    expect(props.a.description).toContain('minimum length 1');
    expect(props.b.description).toContain('greater than or equal to 0');
    expect(out.required).toEqual(expect.arrayContaining(['a', 'b']));
    expect(out.additionalProperties).toBe(false);
  });

  it('hoists non-object keywords (enum, const, items, anyOf) from allOf branches', () => {
    const schema = {
      type: 'object',
      properties: {
        status: { allOf: [{ type: 'string' }, { enum: ['open', 'closed'] }] },
        fixed: { allOf: [{ const: 'x' }] },
        list: { allOf: [{ type: 'array' }, { items: { type: 'string', minLength: 1 } }] },
        union: { allOf: [{ anyOf: [{ type: 'string' }, { type: 'number' }] }] },
      },
    } as unknown as JSONSchema7;

    const out = prepareJsonSchemaForOpenAIStrictMode(schema);
    expect(collectLeakedKeywords(out)).toEqual([]);
    const props = out.properties as any;
    expect(props.status).toMatchObject({ type: 'string', enum: ['open', 'closed'] });
    expect(props.fixed).toMatchObject({ const: 'x' });
    expect(props.list.type).toBe('array');
    expect(props.list.items.description).toContain('minimum length 1');
    expect(props.union.anyOf).toHaveLength(2);
  });

  it('accepts identical duplicate properties across allOf branches', () => {
    const schema = {
      allOf: [
        { type: 'object', properties: { id: { type: 'string' }, a: { type: 'string' } } },
        { type: 'object', properties: { id: { type: 'string' }, b: { type: 'number' } } },
      ],
    } as unknown as JSONSchema7;

    const out = prepareJsonSchemaForOpenAIStrictMode(schema);
    expect(Object.keys(out.properties as object).sort()).toEqual(['a', 'b', 'id']);
    expect(out.required).toEqual(expect.arrayContaining(['a', 'b', 'id']));
  });

  it('treats duplicate properties with different key order as identical', () => {
    const schema = {
      allOf: [
        { type: 'object', properties: { id: { type: 'string', description: 'id', enum: ['a', 'b'] } } },
        { type: 'object', properties: { id: { enum: ['a', 'b'], description: 'id', type: 'string' } } },
      ],
    } as unknown as JSONSchema7;

    const out = prepareJsonSchemaForOpenAIStrictMode(schema);
    expect(out.properties).toEqual({ id: { type: 'string', description: 'id', enum: ['a', 'b'] } });
  });

  it('rejects allOf branches that define the same property differently', () => {
    const schema = {
      allOf: [
        { type: 'object', properties: { id: { type: 'string' } } },
        { type: 'object', properties: { id: { type: 'number' } } },
      ],
    } as unknown as JSONSchema7;

    expect(() => prepareJsonSchemaForOpenAIStrictMode(schema)).toThrow(/property "id" is defined differently/);
  });

  it('rejects allOf branches with conflicting scalar keywords', () => {
    const schema = {
      type: 'object',
      properties: {
        val: { allOf: [{ type: 'string' }, { type: 'number' }] },
      },
    } as unknown as JSONSchema7;

    expect(() => prepareJsonSchemaForOpenAIStrictMode(schema)).toThrow(/conflicting "type" values/);
  });

  it('rejects a node that carries both anyOf and oneOf', () => {
    const schema = {
      type: 'object',
      properties: {
        val: {
          anyOf: [{ type: 'string' }, { type: 'number' }],
          oneOf: [{ type: 'string' }, { type: 'boolean' }],
        },
      },
    } as unknown as JSONSchema7;

    expect(() => prepareJsonSchemaForOpenAIStrictMode(schema)).toThrow(/"oneOf" and "anyOf" on the same node/);
  });

  it('converts oneOf to anyOf and strips its branches', () => {
    const schema = {
      type: 'object',
      properties: {
        pick: {
          oneOf: [
            { type: 'string', maxLength: 4 },
            { type: 'number', minimum: 1 },
          ],
        },
      },
    } as unknown as JSONSchema7;

    const out = prepareJsonSchemaForOpenAIStrictMode(schema);
    expect(collectLeakedKeywords(out)).toEqual([]);
    const pick = (out.properties as any).pick;
    expect(pick.oneOf).toBeUndefined();
    expect(pick.anyOf).toHaveLength(2);
    expect(pick.anyOf[0].description).toContain('maximum length 4');
    expect(pick.anyOf[1].description).toContain('greater than or equal to 1');
  });

  it('drops not/if/then/else and dependency keywords', () => {
    const schema = {
      type: 'object',
      properties: {
        val: { type: 'string' },
      },
      not: { type: 'null' },
      if: { properties: { val: { const: 'x' } } },
      then: { required: ['val'] },
      else: { required: [] },
      dependentRequired: { val: ['other'] },
      dependentSchemas: { val: { required: ['other'] } },
    } as unknown as JSONSchema7;

    const out = prepareJsonSchemaForOpenAIStrictMode(schema);
    expect(collectLeakedKeywords(out)).toEqual([]);
    // Supported structure survives.
    expect((out.properties as any).val).toBeDefined();
  });

  it('drops object-level and contains/unevaluated keywords with no description mapping', () => {
    const schema = {
      type: 'object',
      minProperties: 1,
      maxProperties: 5,
      patternProperties: { '^x': { type: 'string' } },
      unevaluatedProperties: false,
      properties: {
        tags: {
          type: 'array',
          items: { type: 'string' },
          contains: { type: 'string' },
          minContains: 1,
          maxContains: 3,
          unevaluatedItems: false,
        },
      },
    } as unknown as JSONSchema7;

    const out = prepareJsonSchemaForOpenAIStrictMode(schema);
    expect(collectLeakedKeywords(out)).toEqual([]);
  });

  it('drops propertyNames emitted by z.record() (#25235)', () => {
    // Shape zod v4 emits for z.record(z.string(), z.string()).
    const schema = {
      type: 'object',
      properties: {
        labels: { type: 'object', propertyNames: { type: 'string' }, additionalProperties: { type: 'string' } },
      },
      required: ['labels'],
    } as unknown as JSONSchema7;

    const out = prepareJsonSchemaForOpenAIStrictMode(schema) as any;
    expect(collectLeakedKeywords(out)).toEqual([]);
    expect(out.properties.labels.type).toBe('object');
  });
});

describe('prepareJsonSchemaForOpenAIStrictMode allOf with Object.prototype property names', () => {
  const names = ['constructor', 'toString', 'hasOwnProperty', '__proto__'];
  const branch = (name: string, type: 'string' | 'number'): JSONSchema7 =>
    JSON.parse(JSON.stringify({ type: 'object', properties: { [name]: { type } }, required: [name] }));

  it.each(names)('merges a distinct "%s" property as an own key', name => {
    const result = prepareJsonSchemaForOpenAIStrictMode({
      allOf: [branch(name, 'string'), { type: 'object', properties: { age: { type: 'number' } }, required: ['age'] }],
    } as JSONSchema7);
    expect(Object.hasOwn(result.properties!, name)).toBe(true);
    expect((result.properties as Record<string, JSONSchema7>)[name]).toEqual({ type: 'string' });
    expect(result.required).toEqual(expect.arrayContaining([name, 'age']));
    expect(result.additionalProperties).toBe(false);
  });

  it.each(names)('merges identical "%s" definitions', name => {
    const result = prepareJsonSchemaForOpenAIStrictMode({
      allOf: [branch(name, 'string'), branch(name, 'string')],
    } as JSONSchema7);
    expect(Object.hasOwn(result.properties!, name)).toBe(true);
  });

  it.each(names)('rejects conflicting "%s" definitions', name => {
    expect(() =>
      prepareJsonSchemaForOpenAIStrictMode({ allOf: [branch(name, 'string'), branch(name, 'number')] } as JSONSchema7),
    ).toThrow(/defined differently/);
  });
});
