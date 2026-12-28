import { checkKnowledgeSchemas, MAX_KNOWLEDGE_SEQUENCE_SCHEMA_ARRAY_ITEMS } from '../storage/domains/knowledge';
import type {
  KnowledgePropertySchema,
  KnowledgeSequenceItemType,
  KnowledgeSequencePropertiesSchema,
} from '../storage/domains/knowledge';
import { isJsonValue } from '../storage/domains/knowledge/json';
import { compileKnowledgeScopes, KnowledgeDeclarationError } from './declarations';
import type { KnowledgeScopeDeclarations } from './declarations';

/** A Zod 4 schema, typed by shape so the app's own copy of Zod fits. */
interface ZodSchema {
  readonly _zod: { readonly def: object };
}

/** A JSON Schema object, as Zod, Valibot or ArkType export it. */
interface JsonSchemaObject {
  $schema?: string;
  type?: unknown;
  description?: string;
  properties?: object;
  required?: readonly string[];
  additionalProperties?: unknown;
}

/**
 * The properties of one item type, for {@link defineKnowledgeConfig}: a `z.strictObject()` or a JSON Schema
 * object. Knowledge runs every rule of an accepted Zod object. A JSON Schema carries only the rules
 * its exporter wrote; checks the exporter left out stay in the app.
 *
 * @experimental
 */
export type KnowledgeShape = ZodSchema | JsonSchemaObject;

/** @experimental */
export interface DefineKnowledgeConfigInput {
  /** As in {@link KnowledgeConfig.scopes}. */
  scopes: KnowledgeScopeDeclarations;
  /** As in {@link KnowledgeConfig.propertySchemas}, where a type, or its `propertiesSchema`, may be a {@link KnowledgeShape}. */
  propertySchemas?: Record<
    string,
    Omit<KnowledgePropertySchema, 'types'> & {
      types?: Record<
        string,
        | KnowledgeShape
        | (Omit<KnowledgeSequenceItemType, 'propertiesSchema'> & {
            propertiesSchema?: KnowledgeSequencePropertiesSchema | KnowledgeShape;
          })
      >;
    }
  >;
}

/** @experimental */
export interface KnowledgeDefinition {
  scopes: KnowledgeScopeDeclarations;
  propertySchemas: Record<string, KnowledgePropertySchema>;
}

type Fields = Record<string, unknown>;

function refuse(path: string, message: string): never {
  throw new KnowledgeDeclarationError(`${path}: ${message}`);
}

/** Zod and Knowledge read a name every object inherits differently, so one accepts what the other refuses. */
function checkFieldName(path: string, name: string): string {
  if (name in Object.prototype) refuse(`${path}.${name}`, 'every object already has this name; use another.');
  return `${path}.${name}`;
}

const isObject = (value: unknown): value is Fields => !!value && typeof value === 'object' && !Array.isArray(value);

/** Every setting each accepted Zod kind may carry. One that isn't here is a rule Knowledge would not run. */
const ZOD_KINDS: Record<string, string[]> = {
  object: ['shape', 'catchall'],
  optional: ['innerType'],
  string: [],
  number: [],
  boolean: [],
  enum: ['entries'],
};

const CANNOT_RUN = 'cannot run in Knowledge; remove it or keep it app-only.';
const TRANSFORM = 'transform() cannot run in Knowledge; share the input schema and transform only in the app.';
const ZOD_HINTS: Record<string, string> = {
  array: 'an unbounded list cannot run in Knowledge; declare the type as JSON Schema with maxItems.',
  literal: 'literal() is not supported; use z.enum([...]).',
  pipe: TRANSFORM,
  transform: TRANSFORM,
};

/**
 * One Zod node's settings and description. Refuses a node that does anything more than its kind does,
 * reading the schema itself: an export to JSON Schema drops checks without saying so.
 */
function zodNode(input: unknown, path: string): { def: Fields; description?: string } {
  const node = input as { _zod?: { def: Fields; version?: { major?: number }; traits?: Set<string> }; meta?: unknown };
  const zod = node?._zod;
  if (zod?.version?.major !== 4 || !zod.traits?.has('ZodType') || typeof node.meta !== 'function') {
    refuse(path, "needs a schema from Zod 4's `zod` package, or a plain JSON Schema.");
  }
  const { def } = zod;
  const kind = String(def.type);
  if (!Object.hasOwn(ZOD_KINDS, kind)) refuse(path, ZOD_HINTS[kind] ?? `${kind}() ${CANNOT_RUN}`);
  // Refuses an explicit undefined, which Knowledge treats as a field left out.
  if (zod.traits.has('ZodExactOptional')) refuse(path, 'exactOptional() is not supported; use optional().');
  const [check] = (def.checks as Array<{ _zod?: { def?: Fields } }> | undefined) ?? [];
  if (check) {
    const name = check._zod?.def?.check;
    refuse(path, `${!name || name === 'custom' ? 'refine()' : `the ${name} check`} ${CANNOT_RUN}`);
  }
  // `error` only words the app's own message.
  const allowed = ['type', 'checks', 'error', ...ZOD_KINDS[kind]!];
  const extra = Object.keys(def).find(key => def[key] !== undefined && def[key] !== false && !allowed.includes(key));
  if (extra)
    refuse(path, `${extra === 'coerce' ? 'coercion' : `the ${String(def.format ?? extra)} check`} ${CANNOT_RUN}`);
  // A class can change what its kind accepts without any setting, as exactOptional() does.
  const name = `Zod${kind[0]!.toUpperCase()}${kind.slice(1)}`;
  const known = ['ZodType', '$ZodType', name, `_${name}`, `$${name}`, `$${name}JIT`];
  const custom = [...zod.traits].find(trait => !known.includes(trait));
  if (custom) refuse(path, `${custom} ${CANNOT_RUN}`);
  const { description, ...metadata } = (node.meta() as Fields | undefined) ?? {};
  const [unknown] = Object.keys(metadata);
  if (unknown) refuse(path, `Knowledge keeps only a description; remove ${JSON.stringify(unknown)} from meta().`);
  return { def, description: description as string | undefined };
}

function fromZodField(input: unknown, path: string): { required: boolean; property: Fields } {
  let { def, description } = zodNode(input, path);
  let required = true;
  while (def.type === 'optional') {
    required = false;
    const inner = zodNode(def.innerType, path);
    def = inner.def;
    description ??= inner.description;
  }
  if (def.type === 'object') refuse(path, 'nested objects are not supported; use flat fields.');
  const property: Fields = { type: def.type };
  if (def.type === 'enum') {
    const values = Object.values(def.entries as Fields);
    if (!values.every(value => typeof value === 'string')) refuse(path, 'enum choices must all be strings.');
    Object.assign(property, { type: 'string', enum: values.sort() });
  }
  return { required, property: { ...property, ...(description !== undefined && { description }) } };
}

function fromZod(input: ZodSchema, path: string, strict: string | undefined): Fields {
  const { def, description } = zodNode(input, path);
  const catchall = def.catchall as { _zod?: { def?: Fields } } | undefined;
  if (def.type !== 'object' || catchall?._zod?.def?.type !== 'never') refuse(path, 'use z.strictObject({ ... }).');
  if (strict) refuse(path, strict);
  const fields = Object.entries(def.shape as Fields).map(
    ([key, field]) => [key, fromZodField(field, checkFieldName(path, key))] as const,
  );
  return itemType(
    description,
    Object.fromEntries(fields.map(([key, { property }]) => [key, property])),
    fields.filter(([, field]) => field.required).map(([key]) => key),
  );
}

function fromJsonSchema(input: Fields, path: string, strict: string | undefined): Fields {
  const { $schema: _, additionalProperties, description, properties, required, ...rest } = input;
  if (additionalProperties === false) {
    if (strict) refuse(path, strict);
  } else if (additionalProperties !== undefined && additionalProperties !== true) {
    refuse(path, 'additionalProperties must be true or false.');
  } else if (!strict) {
    refuse(path, 'strict: true refuses undeclared fields; set additionalProperties to false to say the same.');
  }
  if (!isObject(properties)) refuse(path, 'needs an object schema with properties.');
  const fields = Object.entries(properties).map(([key, value]) => {
    checkFieldName(path, key);
    if (!isObject(value)) refuse(`${path}.${key}`, 'must be an object.');
    if (value.type === 'array' && value.maxItems === undefined) {
      refuse(`${path}.${key}`, `set maxItems, at most ${MAX_KNOWLEDGE_SEQUENCE_SCHEMA_ARRAY_ITEMS}.`);
    }
    // Some exporters leave the type out, since the choices already decide it.
    const choices = value.type === undefined && Array.isArray(value.enum) ? value.enum : [];
    const type = (['string', 'number'] as const).find(
      name => choices.length > 0 && choices.every(choice => typeof choice === name),
    );
    const sorted = Array.isArray(value.enum) ? { ...value, enum: [...value.enum].sort() } : value;
    return [key, type ? { type, ...sorted } : sorted];
  });
  return itemType(description, Object.fromEntries(fields), required, rest);
}

/** Lists are sorted throughout: their order means nothing, but it would count as a changed schema. */
function itemType(
  description: unknown,
  properties: Fields,
  required: unknown,
  rest: Fields = { type: 'object' },
): Fields {
  return {
    ...(description !== undefined && { description }),
    propertiesSchema: {
      ...rest,
      properties,
      ...(required !== undefined &&
        !(Array.isArray(required) && !required.length) && {
          required: Array.isArray(required) ? [...required].sort() : required,
        }),
    },
  };
}

const hasOwn = (value: Fields, keys: string[]) => keys.some(key => Object.hasOwn(value, key));

/** One entry of `types` as config takes it. `strict` is what to say when the shape needs a strict schema and this isn't one. */
function normalizeType(input: unknown, path: string, strict: string | undefined): unknown {
  const convert = (shape: unknown, isShape: (value: Fields) => boolean): Fields | undefined => {
    if (isObject(shape) && '_zod' in shape) return fromZod(shape as unknown as ZodSchema, path, strict);
    // A JSON Schema that Zod exports carries a `~standard` of its own, beside `type: 'object'`.
    if (
      typeof shape === 'function' ||
      (isObject(shape) && shape.type !== 'object' && ('~standard' in shape || '_def' in shape))
    ) {
      refuse(path, "needs a schema from Zod 4's `zod` package, or a plain JSON Schema.");
    }
    return isObject(shape) && isShape(shape) ? fromJsonSchema(shape, path, strict) : undefined;
  };
  const direct = convert(input, value =>
    hasOwn(value, ['$schema', '$ref', 'type', 'properties', 'required', 'additionalProperties']),
  );
  if (direct || !isObject(input)) return direct ?? input;
  // Here a schema without either keyword is Knowledge's own, which leaves undeclared fields to `strict`.
  const nested = convert(input.propertiesSchema, value => hasOwn(value, ['$schema', 'additionalProperties']));
  return nested ? { ...nested, ...input, propertiesSchema: nested.propertiesSchema } : input;
}

/**
 * Declares scopes and property schemas once, as plain data for both `new Knowledge()` and a deploy.
 * An item type may be the `z.strictObject()` the app parses with, or a JSON Schema: Knowledge then
 * accepts the same properties the app does. A rule Knowledge can't run is refused by name, never
 * dropped. Keep such a rule in the app by sharing the base object and refining it there.
 *
 * ```ts
 * export const ticket = z.strictObject({ subject: z.string(), urgent: z.boolean().optional() });
 * export const knowledge = defineKnowledgeConfig({
 *   scopes: { 'team:$teamId': { access: [{ principal: 'self', role: 'viewer' }] } },
 *   propertySchemas: { support: { strict: true, types: { ticket } } },
 * });
 * ```
 *
 * @experimental
 */
export function defineKnowledgeConfig(input: DefineKnowledgeConfigInput): KnowledgeDefinition {
  const other = Object.keys(input).find(key => key !== 'scopes' && key !== 'propertySchemas');
  if (other) {
    throw new KnowledgeDeclarationError(
      `defineKnowledgeConfig takes scopes and propertySchemas; pass ${JSON.stringify(other)} to new Knowledge().`,
    );
  }
  const { scopes, propertySchemas = {} } = input;
  if (!isObject(scopes) || isJsonValue(scopes) !== true) {
    throw new KnowledgeDeclarationError(
      'scopes must be plain JSON: an object with no functions, class instances or undefined.',
    );
  }
  // Hosted Knowledge declares `org:$orgId` and others itself, so only what runs this can check references.
  compileKnowledgeScopes(structuredClone(scopes), { checkReferences: false });
  const schemas = Object.entries(propertySchemas).map(([name, schema]) => {
    if (!isObject(schema)) return [name, schema];
    const { propertiesSchema, types } = schema as Fields;
    if (
      typeof propertiesSchema === 'function' ||
      (isObject(propertiesSchema) && ('_zod' in propertiesSchema || '~standard' in propertiesSchema))
    ) {
      refuse(name, 'move the validator into types; Knowledge refuses undeclared fields only on typed records.');
    }
    if (!isObject(types)) return [name, schema];
    const strict = schema.strict === true ? undefined : `set ${name}.strict to true`;
    const entries = Object.entries(types).map(([type, value]) => [
      type,
      normalizeType(value, `${name}.${type}`, strict),
    ]);
    return [name, { ...schema, types: Object.fromEntries(entries) }];
  });
  return structuredClone({ scopes, propertySchemas: checkKnowledgeSchemas(Object.fromEntries(schemas)) });
}
