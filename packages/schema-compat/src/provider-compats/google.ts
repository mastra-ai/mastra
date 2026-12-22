import type { JSONSchema7 } from 'json-schema';
import type { ZodType as ZodTypeV3 } from 'zod/v3';
import type { ZodType as ZodTypeV4 } from 'zod/v4';
import type { Targets } from 'zod-to-json-schema';
import type { Schema } from '../json-schema';
import { jsonSchema } from '../json-schema';
import { SchemaCompatLayer } from '../schema-compatibility';
import type { PublicSchema } from '../schema.types';
import { standardSchemaToJSONSchema, toStandardSchema } from '../standard-schema/standard-schema';
import type { StandardSchemaWithJSON } from '../standard-schema/standard-schema.types';
import type { ModelInformation } from '../types';
import { derefLocal, inlineLegacyReferences, toGeminiJSONSchema, toGeminiWireSchema } from './google-schema';

/** Whether `schema` accepts `null`. */
function allowsNull(schema: Record<string, unknown>, root: Record<string, unknown>): boolean {
  const pending = [schema];
  const seen = new Set<Record<string, unknown>>();
  while (pending.length) {
    const node = derefLocal(pending.pop()!, root);
    if (seen.has(node)) continue;
    seen.add(node);
    if (node.type === 'null' || (Array.isArray(node.type) && node.type.includes('null'))) return true;
    if (Array.isArray(node.enum) && node.enum.includes(null)) return true;
    if (node.type === undefined && node.anyOf === undefined && node.enum === undefined && node.$ref === undefined)
      return true;
    if (Array.isArray(node.anyOf)) {
      for (const branch of node.anyOf) {
        if (branch === true) return true;
        if (branch && typeof branch === 'object') pending.push(branch);
      }
    }
  }
  return false;
}

/**
 * Sends tool schemas to Gemini as written, changing only what Gemini or the AI SDK's Gemini conversion rejects or
 * ignores (see `google-schema.ts`). Arguments are still validated against the original schema.
 */
export class GoogleSchemaCompatLayer extends SchemaCompatLayer {
  readonly #specificationVersion?: string;

  constructor(model: ModelInformation & { specificationVersion?: string }) {
    super(model);
    this.#specificationVersion = model.specificationVersion;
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

  /** The rules apply to the JSON Schema that is sent, so the Zod schema is left as it is. */
  processZodType(value: ZodTypeV3): ZodTypeV3;
  processZodType(value: ZodTypeV4): ZodTypeV4;
  processZodType(value: ZodTypeV3 | ZodTypeV4): ZodTypeV3 | ZodTypeV4 {
    return value;
  }

  public processToJSONSchema(schema: PublicSchema<any>, io: 'input' | 'output' = 'input'): JSONSchema7 {
    return this.#wireSchema(this.#markedJSONSchema(schema, io));
  }

  #wireSchema(marked: JSONSchema7): JSONSchema7 {
    const schema = toGeminiWireSchema(marked, this.#specificationVersion);
    return this.#specificationVersion === 'v1' ? inlineLegacyReferences(schema) : schema;
  }

  /** The schema to send, still carrying Mastra's markers for reading the model's arguments. */
  #markedJSONSchema(schema: PublicSchema<any>, io: 'input' | 'output'): JSONSchema7 {
    return toGeminiJSONSchema(standardSchemaToJSONSchema(toStandardSchema(schema), { target: 'draft-07', io }));
  }

  processToAISDKSchema(zodSchema: ZodTypeV3 | ZodTypeV4): Schema {
    const marked = this.#markedJSONSchema(zodSchema, 'input') as Record<string, unknown>;

    return jsonSchema(this.#wireSchema(marked), {
      validate: (value: unknown) => {
        const transformed = this.#traverse(value, marked, marked);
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
          const marked = this.#markedJSONSchema(schema, 'input') as Record<string, unknown>;
          // Date strings become Dates, then the original schema validates
          return originalStandardSchema['~standard'].validate(this.#traverse(value, marked, marked));
        },
        jsonSchema: {
          input: () => this.processToJSONSchema(schema, 'input') as Record<string, unknown>,
          output: () => this.processToJSONSchema(schema, 'output') as Record<string, unknown>,
        },
      },
    };
  }

  #traverse(
    value: unknown,
    schema: Record<string, unknown>,
    root: Record<string, unknown>,
    intersections?: Set<Record<string, unknown>>,
  ): unknown {
    const resolved = this.#resolveAnyOf(derefLocal(schema, root), value, root);

    if (Array.isArray(resolved.allOf) && !intersections?.has(resolved)) {
      intersections ??= new Set();
      intersections.add(resolved);
      for (const member of resolved.allOf) {
        if (member && typeof member === 'object') value = this.#traverse(value, member, root, intersections);
      }
      intersections.delete(resolved);
    }

    if (resolved['x-date'] === true && typeof value === 'string') {
      return new Date(value);
    }

    const isArrayType =
      resolved.type === 'array' || (Array.isArray(resolved.type) && (resolved.type as string[]).includes('array'));
    if (isArrayType) {
      if (!Array.isArray(value)) {
        return value;
      }
      return value.map(item => this.#traverse(item, resolved.items as Record<string, unknown>, root));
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
    const required = Array.isArray(resolved.required) ? (resolved.required as string[]) : [];
    for (const key in obj) {
      const property = properties[key];
      if (!property) continue;
      // Gemini sometimes sends null for a field it leaves out. An optional field that can't be null is read as left out.
      if (obj[key] === null && !required.includes(key) && !allowsNull(property, root)) {
        delete obj[key];
        continue;
      }
      obj[key] = this.#traverse(obj[key], property, root);
    }

    return obj;
  }

  #resolveAnyOf(
    schema: Record<string, unknown>,
    value: unknown,
    root: Record<string, unknown>,
  ): Record<string, unknown> {
    if (!Array.isArray(schema.anyOf)) return schema;

    const type = Array.isArray(value) ? 'array' : value === null ? 'null' : typeof value;
    const branches = (schema.anyOf as Record<string, unknown>[]).map(branch => derefLocal(branch, root));
    const matches = branches.filter(branch => {
      const types = Array.isArray(branch.type) ? branch.type : [branch.type];
      return types.includes(type) || (Number.isInteger(value) && types.includes('integer'));
    });
    if (type === 'object' && matches.length > 1) {
      const fields = value as Record<string, unknown>;
      for (const branch of matches) {
        const properties = branch.properties as Record<string, Record<string, unknown>> | undefined;
        if (!properties) continue;
        const literals = Object.entries(properties).filter(([, property]) => typeof property.const === 'string');
        if (literals.length && literals.every(([key, property]) => fields[key] === property.const)) return branch;
      }
    }
    return matches[0] ?? branches.find(branch => branch.type !== 'null') ?? schema;
  }
}
