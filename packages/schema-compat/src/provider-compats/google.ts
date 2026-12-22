import type { JSONSchema7 } from 'json-schema';
import { z } from 'zod';
import type { ZodType as ZodTypeV3, ZodObject as ZodObjectV3 } from 'zod/v3';
import type { ZodType as ZodTypeV4, ZodObject as ZodObjectV4 } from 'zod/v4';
import type { Targets } from 'zod-to-json-schema';
import type { Schema } from '../json-schema';
import { jsonSchema } from '../json-schema';
import {
  isAllOfSchema,
  isArraySchema,
  isNumberSchema,
  isObjectSchema,
  isStringSchema,
  isUnionSchema,
} from '../json-schema/utils';
import { SchemaCompatLayer } from '../schema-compatibility';
import type { PublicSchema } from '../schema.types';
import { standardSchemaToJSONSchema, toStandardSchema } from '../standard-schema/standard-schema';
import type { StandardSchemaWithJSON } from '../standard-schema/standard-schema.types';
import type { ModelInformation } from '../types';
import { isOptional, isNullable, isNull, isObj, isArr, isUnion, isString, isNumber, isIntersection } from '../zodTypes';

function fixAISDKNullableUnionTypes(schema: Record<string, any>): Record<string, any> {
  if (typeof schema !== 'object' || schema === null) {
    return schema;
  }

  const result = { ...schema };

  if (Array.isArray(result.type)) {
    const nonNullTypes = result.type.filter((t: string) => t !== 'null');
    if (nonNullTypes.length === 1) {
      result.type = nonNullTypes[0];
      result.nullable = true;
    } else {
      delete result.type;
      delete result.nullable;
    }
  }

  if (Array.isArray(result.enum) && result.enum.some((value: unknown) => typeof value !== 'string')) {
    delete result.enum;
  }

  if ('const' in result && typeof result.const !== 'string') {
    delete result.const;
  }

  if (result.anyOf && Array.isArray(result.anyOf)) {
    const nullSchema = result.anyOf.find((s: any) => typeof s === 'object' && s !== null && s.type === 'null');
    const nonNullSchemas = result.anyOf.filter((s: any) => !(typeof s === 'object' && s !== null && s.type === 'null'));

    if (nullSchema) {
      const { anyOf: _, ...rest } = result;
      if (nonNullSchemas.length === 1 && typeof nonNullSchemas[0] === 'object' && nonNullSchemas[0] !== null) {
        const fixedOther = fixAISDKNullableUnionTypes(nonNullSchemas[0]);
        return fixedOther.type ? { ...rest, ...fixedOther, nullable: true } : { ...rest, ...fixedOther };
      }
      return rest;
    }
  }

  if (result.properties && typeof result.properties === 'object') {
    result.properties = Object.fromEntries(
      Object.entries(result.properties).map(([key, value]) => [key, fixAISDKNullableUnionTypes(value as any)]),
    );
  }

  if (result.items) {
    if (Array.isArray(result.items)) {
      result.items = result.items.map((item: any) => fixAISDKNullableUnionTypes(item));
    } else {
      result.items = fixAISDKNullableUnionTypes(result.items);
    }
  }

  if (result.additionalProperties && typeof result.additionalProperties === 'object') {
    result.additionalProperties = fixAISDKNullableUnionTypes(result.additionalProperties);
  }

  if (result.anyOf && Array.isArray(result.anyOf)) {
    result.anyOf = result.anyOf.map((s: any) => fixAISDKNullableUnionTypes(s));
  }
  if (result.oneOf && Array.isArray(result.oneOf)) {
    result.oneOf = result.oneOf.map((s: any) => fixAISDKNullableUnionTypes(s));
  }
  if (result.allOf && Array.isArray(result.allOf)) {
    result.allOf = result.allOf.map((s: any) => fixAISDKNullableUnionTypes(s));
  }

  if (result.anyOf && Array.isArray(result.anyOf)) {
    if (result.description) {
      for (const item of result.anyOf) {
        if (typeof item === 'object' && item !== null && !item.description) {
          item.description = result.description;
        }
      }
    }
    return { anyOf: result.anyOf };
  }

  return result;
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value !== '';
}

/**
 * The JSON Schema types of a set of literal values (all numbers count as one
 * `integer` or `number` type), or `undefined` when there are none or one is an
 * object or array.
 */
function inferLiteralTypes(values: unknown[]): string[] | undefined {
  const numberType = values.every(value => typeof value !== 'number' || Number.isInteger(value)) ? 'integer' : 'number';
  const types = new Set<string>();
  for (const value of values) {
    if (typeof value === 'string' || typeof value === 'boolean') {
      types.add(typeof value);
    } else if (typeof value === 'number') {
      types.add(numberType);
    } else {
      return undefined;
    }
  }
  return types.size > 0 ? [...types] : undefined;
}

function appendDescription(description: unknown, note: string): string {
  return typeof description === 'string' && description !== '' ? `${description} ${note}` : note;
}

/** Nodes whose description got an allowed-values note from `toGeminiEnum`. */
const nodesWithAllowedValuesNote = new WeakSet<object>();

/**
 * Gemini's `Schema.enum` only accepts non-empty strings, so any other enum value
 * (numbers, booleans, `""`, `null`) makes the whole request fail with HTTP 400 (#29167).
 *
 * - A string enum on a string (or untyped) node is kept and gets `type: 'string'`;
 *   a `null` among its values becomes `nullable: true`.
 * - Any other enum is dropped. The node keeps (or gets) a `type`, and the allowed
 *   values move into `description` so the model still sees the constraint.
 *
 * Tool-call arguments are still validated against the original schema, so this
 * only changes what is sent to Gemini, not which inputs are accepted.
 */
function toGeminiEnum(s: Record<string, unknown>): void {
  const values = s['enum'];
  if (!Array.isArray(values) || values.length === 0) return;

  // Gemini only allows `enum` on a string node. External JSON Schema may omit `type`.
  const isStringNode = s['type'] === 'string' || (s['type'] === undefined && s['anyOf'] === undefined);
  const hasNull = values.includes(null);
  const nonNull = values.filter(value => value !== null);

  if (isStringNode && nonNull.length > 0 && nonNull.every(isNonEmptyString)) {
    s['enum'] = nonNull;
    s['type'] = 'string';
    if (hasNull) s['nullable'] = true;
    return;
  }

  delete s['enum'];
  if (hasNull) s['nullable'] = true;

  if (s['type'] === undefined && s['anyOf'] === undefined) {
    const types = inferLiteralTypes(nonNull);
    if (types?.length === 1) {
      s['type'] = types[0];
    } else if (types) {
      s['anyOf'] = types.map(type => ({ type }));
    }
  }

  const formatted = values.map(value => JSON.stringify(value));
  const note = formatted.length === 1 ? `Must be ${formatted[0]}.` : `Must be one of: ${formatted.join(', ')}.`;
  s['description'] = appendDescription(s['description'], note);
  nodesWithAllowedValuesNote.add(s);
}

/**
 * Inline `$ref` pointers one level and drop `definitions`/`$defs`.
 * Gemini can't follow JSON Schema `$ref`s — they cause silent mis-fills.
 * Self-references (recursive schemas) are collapsed to `{ type: 'object' }`
 * to avoid infinite expansion.
 */
function inlineRefsAndDropDefinitions(schema: Record<string, unknown>): void {
  // Check for any $ref in the schema tree (may be nested, e.g. { properties: { x: { $ref: "#" } } })
  const json = JSON.stringify(schema);
  if (!json.includes('"$ref"')) return;

  const defs =
    (schema['definitions'] as Record<string, Record<string, unknown>> | undefined) ??
    (schema['$defs'] as Record<string, Record<string, unknown>> | undefined);

  // Snapshot the original schema before any mutations so $ref: "#" resolves correctly
  const snapshot = JSON.parse(json) as Record<string, unknown>;
  const snapshotDefs =
    (snapshot['definitions'] as Record<string, Record<string, unknown>> | undefined) ??
    (snapshot['$defs'] as Record<string, Record<string, unknown>> | undefined);
  resolveRefs(schema, snapshot, snapshotDefs ?? defs ?? {}, new Set());

  delete schema['definitions'];
  delete schema['$defs'];
}

function resolveRefs(
  node: Record<string, unknown>,
  rootSnapshot: Record<string, unknown>,
  defs: Record<string, Record<string, unknown>>,
  visiting: Set<string>,
): void {
  if (typeof node !== 'object' || node === null) return;

  for (const [key, value] of Object.entries(node)) {
    if (key === '$ref' && typeof value === 'string') {
      const resolved = resolveRef(value, rootSnapshot, defs);
      if (!resolved || visiting.has(value)) {
        // Self-reference or unresolvable — collapse to plain object
        delete node['$ref'];
        node['type'] = 'object';
      } else {
        delete node['$ref'];
        visiting.add(value);
        // Deep-clone from the immutable snapshot, resolve nested refs, then merge
        const clone = JSON.parse(JSON.stringify(resolved)) as Record<string, unknown>;
        resolveRefs(clone, rootSnapshot, defs, visiting);
        visiting.delete(value);
        Object.assign(node, clone);
      }
    } else if (Array.isArray(value)) {
      for (const item of value) {
        if (typeof item === 'object' && item !== null) {
          resolveRefs(item as Record<string, unknown>, rootSnapshot, defs, visiting);
        }
      }
    } else if (typeof value === 'object' && value !== null) {
      resolveRefs(value as Record<string, unknown>, rootSnapshot, defs, visiting);
    }
  }
}

function resolveRef(
  ref: string,
  rootSnapshot: Record<string, unknown>,
  defs: Record<string, Record<string, unknown>>,
): Record<string, unknown> | undefined {
  if (ref === '#') return rootSnapshot;

  // Handle #/definitions/Foo or #/$defs/Foo
  const match = ref.match(/^#\/(?:definitions|\$defs)\/(.+)$/);
  if (match) {
    return defs[match[1]!];
  }

  return undefined;
}

/**
 * Rewrite OpenAPI `nullable: true` as JSON Schema null unions. AI SDK 7 sends tool
 * schemas to Gemini as JSON Schema, where `nullable` is not a keyword (#33577).
 */
function nullableToJSONSchemaNull(node: unknown): void {
  if (typeof node !== 'object' || node === null) return;
  const s = node as Record<string, unknown>;

  for (const key of ['anyOf', 'allOf']) {
    if (Array.isArray(s[key])) s[key].forEach(nullableToJSONSchemaNull);
  }
  nullableToJSONSchemaNull(s['items']);
  if (typeof s['properties'] === 'object' && s['properties'] !== null) {
    Object.values(s['properties']).forEach(nullableToJSONSchemaNull);
  }

  const isNullable = s['nullable'] === true;
  delete s['nullable'];
  if (!isNullable) return;

  if (Array.isArray(s['anyOf'])) {
    s['anyOf'] = [...s['anyOf'], { type: 'null' }];
    // A `type` beside `anyOf` applies to every branch, so it has to allow null too.
    if (typeof s['type'] === 'string') s['type'] = [s['type'], 'null'];
  } else if (Array.isArray(s['enum'])) {
    // Gemini rejects `null` inside `enum`, so it gets its own branch.
    s['anyOf'] = [{ type: s['type'], enum: s['enum'] }, { type: 'null' }];
    delete s['type'];
    delete s['enum'];
  } else if (typeof s['type'] === 'string') {
    s['type'] = [s['type'], 'null'];
  } else if (Array.isArray(s['allOf'])) {
    s['anyOf'] = [{ allOf: s['allOf'] }, { type: 'null' }];
    delete s['allOf'];
  }
}

export class GoogleSchemaCompatLayer extends SchemaCompatLayer {
  constructor(model: ModelInformation) {
    super(model);
  }

  /** AI SDK 7 (`v4`) models take JSON Schema; older ones take the OpenAPI subset. */
  #takesJSONSchema(): boolean {
    return this.getModel().specificationVersion === 'v4';
  }

  getSchemaTarget(): Targets | undefined {
    return 'jsonSchema7';
  }

  shouldApply(): boolean {
    if (this.getModel().modelId.includes('claude')) {
      return false;
    }

    return (
      this.getModel().provider.includes('google') ||
      this.getModel().modelId.includes('gemini-') ||
      this.getModel().modelId.includes('google')
    );
  }
  processZodType(value: ZodTypeV3): ZodTypeV3;
  processZodType(value: ZodTypeV4): ZodTypeV4;
  processZodType(value: ZodTypeV3 | ZodTypeV4): ZodTypeV3 | ZodTypeV4 {
    if (isOptional(z)(value)) {
      return this.defaultZodOptionalHandler(value, [
        'ZodObject',
        'ZodArray',
        'ZodUnion',
        'ZodString',
        'ZodNumber',
        'ZodNullable',
      ]);
    } else if (isNullable(z)(value)) {
      return this.defaultZodNullableHandler(value);
    } else if (isNull(z)(value)) {
      // Google models don't support null, so we need to convert it to any and then refine it to null
      return z
        .any()
        .refine(v => v === null, { message: 'must be null' })
        .describe(value.description || 'must be null');
    } else if (isObj(z)(value)) {
      return this.defaultZodObjectHandler(value);
    } else if (isArr(z)(value)) {
      return this.defaultZodArrayHandler(value, []);
    } else if (isUnion(z)(value)) {
      return this.defaultZodUnionHandler(value);
    } else if (isString(z)(value)) {
      // Google models support these properties but the model doesn't respect them, but it respects them when they're
      // added to the tool description
      return this.defaultZodStringHandler(value);
    } else if (isNumber(z)(value)) {
      // Google models support these properties but the model doesn't respect them, but it respects them when they're
      // added to the tool description
      return this.defaultZodNumberHandler(value);
    } else if (isIntersection(z)(value)) {
      return this.defaultZodIntersectionHandler(value);
    }
    return this.defaultUnsupportedZodTypeHandler(value as ZodObjectV4<any> | ZodObjectV3<any>);
  }

  public processToJSONSchema(schema: PublicSchema<any>, io?: 'input' | 'output'): JSONSchema7 {
    const result = super.processToJSONSchema(schema, io);
    inlineRefsAndDropDefinitions(result as Record<string, unknown>);
    if (this.#takesJSONSchema()) nullableToJSONSchemaNull(result);
    return result;
  }

  processToAISDKSchema(zodSchema: ZodTypeV3 | ZodTypeV4): Schema {
    const compat = this.processToCompatSchema(zodSchema);
    const transformedJsonSchema = standardSchemaToJSONSchema(compat);
    const fixedJsonSchema = this.#takesJSONSchema()
      ? transformedJsonSchema
      : (fixAISDKNullableUnionTypes(transformedJsonSchema as Record<string, any>) as JSONSchema7);

    return jsonSchema(fixedJsonSchema, {
      validate: (value: unknown) => {
        const transformed = this.#traverse(value, fixedJsonSchema as Record<string, unknown>);
        const result = zodSchema.safeParse(transformed);
        return result.success ? { success: true, value: result.data } : { success: false, error: result.error };
      },
    });
  }

  public processToCompatSchema<T>(schema: PublicSchema<T>): StandardSchemaWithJSON<T> {
    const originalStandardSchema = toStandardSchema(schema);

    return {
      '~standard': {
        version: 1,
        vendor: 'mastra',
        validate: (value: unknown) => {
          const transformedJsonSchema = this.processToJSONSchema(schema, 'input') as Record<string, unknown>;
          const transformed = this.#traverse(value, transformedJsonSchema);
          return originalStandardSchema['~standard'].validate(transformed);
        },
        jsonSchema: {
          input: () => {
            return this.processToJSONSchema(schema, 'input') as Record<string, unknown>;
          },
          output: () => {
            return this.processToJSONSchema(schema, 'output') as Record<string, unknown>;
          },
        },
      },
    };
  }

  preProcessJSONNode(schema: JSONSchema7): void {
    if (isAllOfSchema(schema)) {
      this.defaultAllOfHandler(schema);
    }

    if (isObjectSchema(schema)) {
      this.defaultObjectHandler(schema);
    } else if (isNumberSchema(schema)) {
      this.defaultNumberHandler(schema);
    } else if (isArraySchema(schema)) {
      this.defaultArrayHandler(schema);
    } else if (isStringSchema(schema)) {
      this.defaultStringHandler(schema);
    }
  }

  postProcessJSONNode(schema: JSONSchema7): void {
    // Handle union schemas in post-processing (after children are processed)
    if (isUnionSchema(schema)) {
      this.defaultUnionHandler(schema);
    }

    const s = schema as Record<string, unknown>;

    // Strip keywords Gemini rejects (OpenAPI 3.0 Schema Object subset)
    delete s['$schema'];
    delete s['additionalProperties'];
    delete s['propertyNames'];

    // Rewrite type arrays: `type: ['string', 'null']` → `type: 'string', nullable: true`
    if (Array.isArray(s['type'])) {
      const types = s['type'] as string[];
      const nonNull = types.filter(t => t !== 'null');
      const hasNull = types.includes('null');
      if (nonNull.length === 1) {
        s['type'] = nonNull[0];
        if (hasNull) s['nullable'] = true;
      } else if (nonNull.length === 0 && hasNull) {
        s['type'] = 'object';
        s['nullable'] = true;
      } else {
        // Multiple non-null types — can't be a single OpenAPI 3.0 `type`. Emit an
        // `anyOf` of the per-type variants (the shape Gemini accepts) instead of
        // dropping `type`, which would leave a typeless property Gemini rejects.
        delete s['type'];
        s['anyOf'] = nonNull.map(t => ({ type: t }));
        if (hasNull) s['nullable'] = true;
      }
    }

    // Rewrite `oneOf` → `anyOf` (Gemini accepts anyOf but rejects oneOf)
    if (Array.isArray(s['oneOf'])) {
      s['anyOf'] = s['oneOf'];
      delete s['oneOf'];
    }

    // Rewrite `const: value` → `enum: [value]`
    if ('const' in s) {
      s['enum'] = [s['const']];
      delete s['const'];
    }

    toGeminiEnum(s);

    // Fix tuple items: `items: [schema, ...]` (array form) → `items: { anyOf: [...] }` (single-schema)
    if (Array.isArray(s['items'])) {
      s['items'] = { anyOf: s['items'] };
      // Drop tuple-specific keywords that aren't in OpenAPI 3.0
      delete s['minItems'];
      delete s['maxItems'];
    }

    // Collapse nullable anyOf: `{ anyOf: [{ type: T }, { type: 'null' }] }` → `{ type: T, nullable: true }`
    if (Array.isArray(s['anyOf'])) {
      const variants = s['anyOf'] as Record<string, unknown>[];
      const nonNull = variants.filter(v => v && typeof v === 'object' && v['type'] !== 'null');
      const hasNull = variants.some(v => v && typeof v === 'object' && v['type'] === 'null');

      if (hasNull && nonNull.length === 1) {
        const base = nonNull[0]!;
        const parentDescription = s['description'];
        const carriesNote = nodesWithAllowedValuesNote.has(s) || nodesWithAllowedValuesNote.has(base);
        delete s['anyOf'];
        Object.assign(s, base);
        // When either side carries an allowed-values note from `toGeminiEnum`, keep both
        // descriptions (parent first) instead of letting the branch overwrite the parent's.
        // Zod v3 and `.nullish()` already copy the parent description into the branch, so
        // skip the merge when the branch description starts with it.
        if (carriesNote) {
          const baseDescription = base['description'];
          if (
            isNonEmptyString(parentDescription) &&
            isNonEmptyString(baseDescription) &&
            !baseDescription.startsWith(parentDescription)
          ) {
            s['description'] = appendDescription(parentDescription, baseDescription);
          }
          // A further nullable wrapper around this node must merge its description too.
          nodesWithAllowedValuesNote.add(s);
        }
        s['nullable'] = true;
      } else if (hasNull && nonNull.length > 1) {
        s['anyOf'] = nonNull;
        s['nullable'] = true;
      }
    }

    // Any node that still lacks a Gemini-recognised shape (`type`, `anyOf`, `oneOf`,
    // `allOf`, `$ref`, `enum`, or object/array structure) — e.g. a `z.any()` that
    // serialises to `{}` — is rewritten into a permissive `anyOf` rather than left
    // typeless (which Gemini rejects) or deleted (which silently drops a field the
    // model is expected to fill, e.g. `resumeData` in tool suspend/resume).
    if (
      !s['type'] &&
      !s['anyOf'] &&
      !s['oneOf'] &&
      !s['allOf'] &&
      !s['$ref'] &&
      !s['enum'] &&
      !s['const'] &&
      !s['properties'] &&
      !s['items']
    ) {
      s['anyOf'] = [
        ...['string', 'number', 'integer', 'boolean', 'object'].map(t => ({ type: t })),
        {
          type: 'array',
          items: { anyOf: ['string', 'number', 'integer', 'boolean', 'object'].map(t => ({ type: t })) },
        },
      ];
      s['nullable'] = true;
    }
  }

  #traverse(value: unknown, schema: Record<string, unknown>): unknown {
    const resolved = this.#resolveAnyOf(schema);

    if (resolved['x-date'] === true && typeof value === 'string') {
      return new Date(value);
    }

    const isArrayType =
      resolved.type === 'array' || (Array.isArray(resolved.type) && (resolved.type as string[]).includes('array'));
    if (isArrayType) {
      if (!Array.isArray(value)) {
        return value;
      }
      return value.map(item => this.#traverse(item, resolved.items as Record<string, unknown>));
    }

    const isObjectType =
      resolved.type === 'object' || (Array.isArray(resolved.type) && (resolved.type as string[]).includes('object'));
    if (!isObjectType) {
      return value;
    }

    const properties = resolved.properties as Record<string, Record<string, unknown>> | undefined;
    if (!properties || !value) {
      return value;
    }

    const obj = value as Record<string, unknown>;
    for (const key in obj) {
      if (properties[key]) {
        obj[key] = this.#traverse(obj[key], properties[key]);
      }
    }

    return obj;
  }

  #resolveAnyOf(schema: Record<string, unknown>): Record<string, unknown> {
    if (Array.isArray(schema.anyOf)) {
      const nonNull = (schema.anyOf as Record<string, unknown>[]).find(s => s.type !== 'null');
      if (nonNull) {
        return nonNull;
      }
    }

    return schema;
  }
}
