import { compile } from '@mastra/schema-compat/validation-runtime';
import type { JSONSchema7 } from 'json-schema';
import type { ZodType as ZodTypeV3 } from 'zod/v3';
import type { ZodType as ZodTypeV4 } from 'zod/v4';
import type { Targets } from 'zod-to-json-schema';
import type { Schema } from '../json-schema';
import { jsonSchema } from '../json-schema';
import { SchemaCompatLayer } from '../schema-compatibility';
import type { PublicSchema, ZodType } from '../schema.types';
import { toStandardSchema as wrapLegacyZod } from '../standard-schema/adapters/zod-v4';
import {
  JSON_SCHEMA_LIBRARY_OPTIONS,
  isStandardSchema,
  isStandardSchemaWithJSON,
  standardSchemaToJSONSchema,
  toStandardSchema,
} from '../standard-schema/standard-schema';
import type { StandardSchemaWithJSON } from '../standard-schema/standard-schema.types';
import type { ModelInformation } from '../types';
import {
  entriesValueSchema,
  localRefTarget,
  mapValueSchema,
  prepareGroqObjects,
  rootMapEntriesSchema,
  toOpenAIJSONSchema,
  withoutMastraMarkers,
} from './openai-schema';

const groqOverride: typeof JSON_SCHEMA_LIBRARY_OPTIONS.override = ctx => {
  const open = ctx.jsonSchema.additionalProperties === undefined;
  JSON_SCHEMA_LIBRARY_OPTIONS.override(ctx);
  if (open && ctx.jsonSchema.additionalProperties === false) delete ctx.jsonSchema.additionalProperties;
  return undefined;
};

type GroqRead = {
  visited: WeakMap<object, { decoded: object; schemas: Set<object> }>;
  resolved: Map<object, Record<string, unknown>>;
};

type MapIssue = { type: 'invalidMapEntry' } | { type: 'ambiguousMap' } | { type: 'repeatedMapKey'; key: string };
class MapInputError extends Error {
  constructor(
    readonly path: PropertyKey[],
    readonly issue: MapIssue,
  ) {
    super(
      issue.type === 'repeatedMapKey'
        ? `The key ${JSON.stringify(issue.key)} appears more than once in this map.`
        : issue.type === 'ambiguousMap'
          ? 'Ambiguous input: the entries match both a map and a list.'
          : 'Expected a list of key/value entries.',
    );
  }
}

export function isOpenAICompatibleModel(model: { provider?: string; modelId?: string }): boolean {
  const provider = model.provider ?? '';
  const modelId = model.modelId ?? '';
  if (provider.includes('openai') || modelId.includes('openai')) return true;
  // @ai-sdk/azure reports `azure.responses` / `azure.chat` / `azure.completion` for every deployment, and the model
  // ID is a user-chosen deployment name. Only treat it as OpenAI when the name clearly contains an OpenAI model token
  // (`gpt`, `chatgpt`, or an o-series like `o3`); custom names such as `production` keep the default behavior.
  // Names that also contain another family (e.g. `claude-o3-test`) are excluded, since that family's layer must win.
  // Tokens are matched case-insensitively and must be whole (a version digit may follow, e.g. `gpt5`, `llama3`).
  return (
    /^azure\.(chat|responses|completion)$/.test(provider) &&
    /(^|[-_./:])(gpt|chatgpt)(?=$|[-_./:]|\d)|(^|[-_./:])o[1-9](?=$|[-_.:])/i.test(modelId) &&
    !/(^|[-_./:])(claude|deepseek|meta|llama|codellama|mistral|ministral|mixtral|codestral|phi|grok|cohere)(?=$|[-_./:]|\d)/i.test(
      modelId,
    )
  );
}

export interface OpenAISchemaCompatOptions {
  /**
   * Set to `false` when the schema is sent without OpenAI strict mode: it is sent as written, except a `pattern`
   * OpenAI cannot parse. Defaults to `true`: every field is listed as required (optional ones nullable), every
   * object is closed, and keywords strict mode rejects are removed.
   */
  strict?: boolean;
}

export class OpenAISchemaCompatLayer extends SchemaCompatLayer {
  protected readonly strictMode: boolean;

  constructor(model: ModelInformation, options: OpenAISchemaCompatOptions = {}) {
    super(model);
    this.strictMode = options.strict ?? true;
  }

  getSchemaTarget(): Targets | undefined {
    return `jsonSchema7`;
  }

  isReasoningModel(): boolean {
    // Match o-series only as a standalone token, so Azure deployment names like `my-o3-deployment` match
    // but `demo1-gpt` or `proto3-chat` do not.
    return /(^|[-_./:])o[1-9](?=$|[-_.:])/i.test(this.getModel().modelId ?? '');
  }

  shouldApply(): boolean {
    const model = this.getModel();
    if (!this.isReasoningModel() && (isOpenAICompatibleModel(model) || model.provider.includes(`groq`))) {
      return true;
    }

    return false;
  }

  /** OpenAI's rules apply to the JSON Schema sent (see {@link processToJSONSchema}), so the Zod schema is not rewritten. */
  processZodType(value: ZodType): ZodType {
    return value;
  }

  /**
   * Builds the JSON Schema sent to OpenAI. A schema that already meets OpenAI's rules for the mode is returned
   * unchanged; otherwise only what the rules require is changed (see `toOpenAIJSONSchema`).
   */
  processToJSONSchema(schema: PublicSchema<any>, io: 'input' | 'output' = 'input'): JSONSchema7 {
    return withoutMastraMarkers(this.#markedJSONSchema(schema, io));
  }

  /** @internal Keep the reader with the actual request that converted the tool. */
  prepareToolSchema(schema: JSONSchema7) {
    const marked = this.#markedJSONSchema(schema, 'input');
    // The tool validator, not the model wrapper, owns date and optional-field normalization.
    const root = withoutMastraMarkers(marked, ['x-optional', 'x-date']) as Record<string, unknown>;
    return {
      schema: withoutMastraMarkers(marked),
      decode: (input: unknown) => {
        try {
          return { value: this.#traverse(input, root, root) };
        } catch (error) {
          if (error instanceof MapInputError) return { issue: error.issue };
          throw error;
        }
      },
    };
  }

  /** The schema sent to OpenAI, with `x-optional` markers for the properties for which strict mode added null. */
  #markedJSONSchema(schema: PublicSchema<any>, io: 'input' | 'output'): JSONSchema7 {
    const model = this.getModel();
    const groq = !this.strictMode && model.provider.includes('groq');
    // Zod 4.1 captures its override when the adapter is created, not at conversion time.
    const standard =
      groq && isStandardSchema(schema) && '_zod' in schema && !isStandardSchemaWithJSON(schema)
        ? wrapLegacyZod(schema, { ...JSON_SCHEMA_LIBRARY_OPTIONS, override: groqOverride })
        : toStandardSchema(schema);
    const jsonSchema = standardSchemaToJSONSchema(standard, {
      target: 'draft-07',
      io,
      override: groq ? groqOverride : undefined,
    });
    if (groq) prepareGroqObjects(jsonSchema);
    return toOpenAIJSONSchema(jsonSchema, {
      strict: this.strictMode,
      fineTuned: model.modelId?.startsWith('ft:') ?? false,
      enforceLimits: !model.provider.includes('groq'),
      responsesApi: model.provider.endsWith('.responses'),
    });
  }

  /**
   * Same JSON Schema as {@link processToCompatSchema}, wrapped for the AI SDK. Arguments are validated against
   * the original schema after `null` for a left-out optional field is read as `undefined`.
   */
  processToAISDKSchema(zodSchema: ZodTypeV3 | ZodTypeV4): Schema {
    // The input view leaves fields with a default optional: the model may leave them out and validation applies the default.
    const markedJsonSchema = this.#markedJSONSchema(zodSchema, 'input');

    return jsonSchema(withoutMastraMarkers(markedJsonSchema), {
      validate: (value: unknown) => {
        const root = markedJsonSchema as Record<string, unknown>;
        let transformed: unknown;
        try {
          transformed = this.#traverse(value, root, root);
        } catch (error) {
          if (error instanceof MapInputError) return { success: false, error };
          throw error;
        }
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
          const transformedJsonSchema = this.#markedJSONSchema(schema, 'input') as Record<string, unknown>;
          // null for a left-out optional field becomes undefined, date strings become Dates
          let transformed: unknown;
          try {
            transformed = this.#traverse(value, transformedJsonSchema, transformedJsonSchema);
          } catch (error) {
            if (error instanceof MapInputError) {
              return { issues: [{ message: error.message, path: error.path }] };
            }
            throw error;
          }

          // Then validate against the original schema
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

  #traverse(
    value: unknown,
    schema: Record<string, unknown>,
    root: Record<string, unknown>,
    path: PropertyKey[] = [],
    read: GroqRead | null = !this.strictMode && this.getModel().provider.includes('groq')
      ? { visited: new WeakMap(), resolved: new Map() }
      : null,
  ): unknown {
    // Use the reference target, not the temporary object created by branch selection.
    const enclosing = derefLocal(schema, root, 0, read?.resolved);
    if (read && value && typeof value === 'object') {
      let state = read.visited.get(value);
      if (!state) {
        // Reuse a single decoded array across branches without writing into the input array.
        state = { decoded: Array.isArray(value) ? value.slice() : value, schemas: new Set() };
        read.visited.set(value, state);
        read.visited.set(state.decoded, state);
      }
      if (state.schemas.has(enclosing)) return state.decoded;
      state.schemas.add(enclosing);
      value = state.decoded;
    }
    const resolved = this.#resolveAnyOf(enclosing, value, root);

    if (resolved['x-date'] === true && typeof value === 'string') {
      return new Date(value);
    }

    const rootEntries = path.length === 0 ? rootMapEntriesSchema(resolved as JSONSchema7) : undefined;
    if (rootEntries) {
      if (!value || typeof value !== 'object' || !('entries' in value) || Object.keys(value).length !== 1)
        throw new MapInputError(path, { type: 'invalidMapEntry' });
      return this.#traverse(
        (value as { entries: unknown }).entries,
        rootEntries as Record<string, unknown>,
        root,
        path,
        read,
      );
    }

    // A map sent as `{ key, value }` entries is read back into the map.
    const entryValue = entriesValueSchema(resolved as JSONSchema7);
    if (entryValue !== undefined && value !== null) {
      if (!Array.isArray(value)) throw new MapInputError(path, { type: 'invalidMapEntry' });
      const map = new Map<string, unknown>();
      for (const entry of value) {
        if (
          !entry ||
          typeof entry !== 'object' ||
          typeof entry.key !== 'string' ||
          !('value' in entry) ||
          Object.keys(entry).length !== 2
        )
          throw new MapInputError(path, { type: 'invalidMapEntry' });
        if (map.has(entry.key)) throw new MapInputError(path, { type: 'repeatedMapKey', key: entry.key });
        map.set(
          entry.key,
          typeof entryValue === 'object'
            ? this.#traverse(entry.value, entryValue as Record<string, unknown>, root, [...path, entry.key], read)
            : entry.value,
        );
      }
      return Object.fromEntries(map);
    }

    const isArrayType =
      resolved.type === 'array' || (Array.isArray(resolved.type) && (resolved.type as string[]).includes('array'));
    if (isArrayType) {
      if (!Array.isArray(value)) {
        return value;
      }
      const tuple = resolved.prefixItems ?? (Array.isArray(resolved.items) ? resolved.items : undefined);
      const rest = Array.isArray(resolved.items) ? resolved.additionalItems : resolved.items;
      const decode = (item: unknown, index: number) => {
        const schema = Array.isArray(tuple) ? (tuple[index] ?? rest) : rest;
        return schema && typeof schema === 'object' ? this.#traverse(item, schema, root, [...path, index], read) : item;
      };
      if (!read) return value.map(decode);
      value.forEach((item, index) => {
        value[index] = decode(item, index);
      });
      return value;
    }

    const isObjectType =
      resolved.type === 'object' || (Array.isArray(resolved.type) && (resolved.type as string[]).includes('object'));
    if (!isObjectType) {
      return value;
    }

    const properties = resolved.properties as Record<string, Record<string, unknown>> | undefined;
    const mapValue = mapValueSchema(resolved as JSONSchema7);
    if (
      (!properties || !Object.keys(properties).length) &&
      mapValue &&
      value &&
      typeof value === 'object' &&
      !Array.isArray(value)
    ) {
      // A map's values may hold maps sent as entries, or dates, of their own.
      const obj = value as Record<string, unknown>;
      for (const key of Object.keys(obj)) {
        obj[key] = this.#traverse(obj[key], mapValue as Record<string, unknown>, root, [...path, key], read);
      }
      return obj;
    }
    if (!properties || !value) {
      return value;
    }

    const obj = value as Record<string, unknown>;
    const enclosingFields =
      read && enclosing.oneOf
        ? (enclosing.properties as Record<string, Record<string, unknown>> | undefined)
        : undefined;
    const optionalProperties = (resolved['x-optional'] ?? []) as string[];
    for (const key in obj) {
      if (optionalProperties.includes(key) && obj[key] === null) {
        obj[key] = undefined;
      } else if (properties[key]) {
        const outer = enclosingFields?.[key];
        if (outer && outer !== properties[key]) {
          obj[key] = this.#traverse(obj[key], outer, root, [...path, key], read);
        }
        obj[key] = this.#traverse(obj[key], properties[key], root, [...path, key], read);
      }
    }

    return obj;
  }

  /**
   * If schema has anyOf, return the variant whose type matches the value's shape
   * (branches are type-specific), falling back to the first non-null variant.
   * Otherwise return the schema itself.
   */
  #resolveAnyOf(
    schema: Record<string, unknown>,
    value: unknown,
    root: Record<string, unknown>,
  ): Record<string, unknown> {
    const variants = schema.anyOf ?? schema.oneOf;
    if (Array.isArray(variants)) {
      const nonNullVariants = (variants as Record<string, unknown>[])
        .map(s => derefLocal(s, root))
        .filter(s => s && s.type !== 'null');

      const valueType = Array.isArray(value)
        ? 'array'
        : value !== null && typeof value === 'object'
          ? 'object'
          : typeof value === 'number'
            ? Number.isInteger(value)
              ? 'integer'
              : 'number'
            : typeof value === 'string' || typeof value === 'boolean'
              ? typeof value
              : undefined;
      if (valueType) {
        const hasType = (variant: Record<string, unknown>, type: string) =>
          (Array.isArray(variant.type) ? (variant.type as string[]) : [variant.type]).includes(type);
        const matches = nonNullVariants.filter(variant => hasType(variant, valueType));
        // Include enclosing keys before discriminator matching, or they look like unknown branch keys.
        if (valueType === 'object' && schema.oneOf === variants && schema.properties) {
          const candidates = matches.map(branch => mergeObjectFields(schema, branch));
          const selected =
            candidates.find(branch => fitsObject(branch, value as Record<string, unknown>, root)) ?? candidates[0];
          if (selected) return selected;
        }
        if (valueType === 'array' && matches.length > 1 && matches.some(m => entriesValueSchema(m) !== undefined)) {
          const candidates = matches.filter(branch => {
            const schema = { definitions: root.definitions, $defs: root.$defs, ...branch } as JSONSchema7;
            return compile(schema).validate(value);
          });
          if (candidates.length === 0) throw new MapInputError([], { type: 'invalidMapEntry' });
          if (
            candidates.some(m => entriesValueSchema(m) !== undefined) &&
            candidates.some(m => entriesValueSchema(m) === undefined)
          )
            throw new MapInputError([], { type: 'ambiguousMap' });
          return candidates[0]!;
        }
        // Several object branches: read the arguments against the branch they fit, so its optional fields are known.
        const exactMatch =
          valueType === 'object' && matches.length > 1
            ? (matches.find(variant => fitsObject(variant, value as Record<string, unknown>, root)) ?? matches[0])
            : matches[0];
        if (exactMatch) {
          return { ...schema, ...exactMatch };
        }
        if (valueType === 'integer') {
          const numberMatch = nonNullVariants.find(variant => hasType(variant, 'number'));
          if (numberMatch) {
            return { ...schema, ...numberMatch };
          }
        }
      }

      if (nonNullVariants[0]) {
        return { ...schema, ...nonNullVariants[0] };
      }
    }

    return schema;
  }
}

/** Read the enclosing fields and the selected branch together, including omission markers. */
function mergeObjectFields(inner: Record<string, unknown>, own: Record<string, unknown>) {
  const merged: Record<string, unknown> = { ...inner, ...own };
  if (inner.properties || own.properties) {
    merged.properties = {
      ...(inner.properties as Record<string, unknown>),
      ...(own.properties as Record<string, unknown>),
    };
  }
  if (inner.required || own.required) {
    merged.required = [...new Set([...((inner.required as string[]) ?? []), ...((own.required as string[]) ?? [])])];
  }
  const optional = [...((inner['x-optional'] as string[]) ?? []), ...((own['x-optional'] as string[]) ?? [])];
  merged['x-optional'] = optional.filter(key => !(merged.required as string[] | undefined)?.includes(key));
  return merged;
}

/**
 * Whether object arguments fit an object branch: every key is one of its properties, every required key is present
 * (null counts for a field left out), and each `const` or `enum` property holds an allowed value.
 */
function fitsObject(variant: Record<string, unknown>, value: Record<string, unknown>, root: Record<string, unknown>) {
  const properties = (variant.properties ?? {}) as Record<string, Record<string, unknown>>;
  const required = (variant.required ?? []) as string[];
  if (Object.keys(value).some(key => !(key in properties))) return false;
  if (required.some(key => !(key in value))) return false;
  return Object.entries(value).every(([key, item]) => {
    const property = derefLocal(properties[key]!, root);
    if (!property || typeof property !== 'object') return true;
    if ('const' in property && property.const !== item) return false;
    if (Array.isArray(property.enum) && !property.enum.includes(item)) return false;
    return true;
  });
}

/**
 * Follows a local `$ref` (`#/$defs/...`, `#/definitions/...`, `#`) to the schema it points at. A single-entry
 * `allOf`, which zod emits around a `$ref` it marks optional, is merged with the node's own keywords, so its own
 * properties are still read.
 */
function derefLocal(
  schema: Record<string, unknown>,
  root: Record<string, unknown>,
  hops = 0,
  cache?: GroqRead['resolved'],
): Record<string, unknown> {
  if (!schema || hops >= 32) return schema;
  const { allOf } = schema;
  if (Array.isArray(allOf) && allOf.length === 1 && allOf[0] && typeof allOf[0] === 'object') {
    const cached = cache?.get(schema);
    if (cached) return cached;
    const { allOf: _, ...own } = schema;
    const inner = derefLocal(allOf[0] as Record<string, unknown>, root, hops + 1, cache);
    const merged = mergeObjectFields(inner, own);
    const result = derefLocal(merged, root, hops + 1, cache);
    cache?.set(schema, result);
    return result;
  }
  if (typeof schema.$ref !== 'string' || !schema.$ref.startsWith('#')) return schema;
  const target = localRefTarget(schema.$ref, root);
  if (!target || typeof target !== 'object') return schema;
  return derefLocal(target as Record<string, unknown>, root, hops + 1, cache);
}
