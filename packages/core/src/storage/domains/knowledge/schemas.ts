import { createHash } from 'node:crypto';
import { isJsonValue, parseKnowledgeSequenceTime } from './json';

/**
 * A property schema name, as `propertySchemas` keys it and a sequence's `itemSchema` names it:
 * lowercase letters, digits, `_` and `-`, starting with a letter or digit, at most 64 characters.
 */
export const KNOWLEDGE_SCHEMA_NAME = /^[a-z0-9][a-z0-9_-]{0,63}$/;
/**
 * A property schema as a sequence's `itemSchema` names it: a config schema's name, or
 * `<importer id>/<name>` for a schema an importer declares.
 */
export const KNOWLEDGE_SCHEMA_REF = /^(?:[a-z][a-z0-9_-]{0,63}\/)?[a-z0-9][a-z0-9_-]{0,63}$/;
/** At most this many property schemas in one Knowledge. */
export const MAX_KNOWLEDGE_PROPERTY_SCHEMAS = 50;
/** At most this many characters in a property schema's `description`. */
export const MAX_KNOWLEDGE_PROPERTY_SCHEMA_DESCRIPTION = 500;
/** An item type key: lowercase letters, digits, `_` and `-`, starting with a letter or digit, at most 64 characters. */
export const KNOWLEDGE_SEQUENCE_ITEM_TYPE = /^[a-z0-9][a-z0-9_-]{0,63}$/;

/** At most this many properties in one properties schema. */
export const MAX_KNOWLEDGE_SEQUENCE_SCHEMA_PROPERTIES = 50;
/** At most this many entries in a scalar array property, and the largest `maxItems`. */
export const MAX_KNOWLEDGE_SEQUENCE_SCHEMA_ARRAY_ITEMS = 1000;
/** At most this many declared types in one property schema. */
export const MAX_KNOWLEDGE_SEQUENCE_ITEM_TYPES = 50;
/** At most this many bytes for a property schema's `types`, and for its `propertiesSchema`, as JSON. */
export const MAX_KNOWLEDGE_SEQUENCE_DECLARATION_BYTES = 64 * 1024;
/** At most this many levels of objects and arrays in a declaration, the outer object counting as one. */
export const MAX_KNOWLEDGE_SEQUENCE_JSON_DEPTH = 64;
export const MAX_KNOWLEDGE_SEQUENCE_ITEM_TYPE_LABEL = 80;
export const MAX_KNOWLEDGE_SEQUENCE_ITEM_TYPE_DESCRIPTION = 500;

/** One property of a properties schema: a scalar, an ISO 8601 `date` string, or an array of scalars. */
export type KnowledgeSequencePropertySchema =
  | { type: 'string'; enum?: string[]; description?: string }
  | { type: 'number'; enum?: number[]; description?: string }
  | { type: 'boolean'; description?: string }
  | { type: 'date'; description?: string }
  | {
      type: 'array';
      items: { type: 'string' | 'number' };
      /** At most {@link MAX_KNOWLEDGE_SEQUENCE_SCHEMA_ARRAY_ITEMS}, which is also the default. */
      maxItems?: number;
      description?: string;
    };

/**
 * A small JSON Schema subset for item properties, the same one page properties will use. Extra keys
 * are allowed unless the named schema declares `strict: true`.
 */
export interface KnowledgeSequencePropertiesSchema {
  type: 'object';
  /** At most {@link MAX_KNOWLEDGE_SEQUENCE_SCHEMA_PROPERTIES}. */
  properties: Record<string, KnowledgeSequencePropertySchema>;
  /** Keys of `properties` an item must have. */
  required?: string[];
}

/** A declared item type: how to show it, and the schema its items' properties must meet, if any. */
export interface KnowledgeSequenceItemType {
  label?: string;
  description?: string;
  propertiesSchema?: KnowledgeSequencePropertiesSchema;
  /**
   * Hides items of this type from every run that isn't an owner of the sequence's scope, until that
   * scope's `itemTypeAccess` lists the type. It can only hide, never grant, so any schema source may set it.
   */
  sensitive?: true;
}

/** Declared item types by type key. Items may also use types that aren't declared; those are free-form. */
export type KnowledgeSequenceItemTypes = Record<string, KnowledgeSequenceItemType>;

/**
 * A named property schema, declared in Knowledge config `propertySchemas`: the properties of one
 * kind of record. A sequence names one for its items (`itemSchema`). Untyped records use
 * `propertiesSchema`; a record whose type `types` declares with its own `propertiesSchema` uses that;
 * any other type is free-form.
 */
export interface KnowledgePropertySchema {
  /** Require a declared type with a properties schema and reject undeclared fields. Defaults to false. */
  strict?: boolean;
  /** Immutable, reviewed definition revision for pinned records. */
  revision?: string;
  /** At most {@link MAX_KNOWLEDGE_PROPERTY_SCHEMA_DESCRIPTION} characters. */
  description?: string;
  /** The schema for untyped records. */
  propertiesSchema?: KnowledgeSequencePropertiesSchema;
  /** Declared types by type key. Flexible schemas also allow undeclared types. */
  types?: KnowledgeSequenceItemTypes;
}

/** An item field breaks the item rules (no content, a field over its limit, a bad type key). Nothing was written. */
export class KnowledgeSequenceItemInvalidError extends TypeError {
  constructor(
    readonly field: string,
    message: string,
  ) {
    super(message);
    this.name = 'KnowledgeSequenceItemInvalidError';
  }
}

/**
 * The item's properties don't meet the schema that applies to it: its type's, or the sequence's for
 * an untyped item. Names the type (null when untyped) and the first failing key. Nothing was written.
 */
export class KnowledgeSequenceItemPropertiesError extends KnowledgeSequenceItemInvalidError {
  /** @internal A strict type requirement, not a property named `type`. */
  declare readonly invalidType?: boolean;

  constructor(
    readonly itemType: string | null,
    readonly key: string,
    problem: string,
  ) {
    super(
      'properties',
      `A sequence item's ${JSON.stringify(key)} property ${problem} (${itemType ? `type ${JSON.stringify(itemType)}` : 'untyped item'}).`,
    );
    this.name = 'KnowledgeSequenceItemPropertiesError';
  }
}

/** A property schema, or a sequence's `itemSchema` name, breaks the schema rules or a limit. Nothing was written. */
export class KnowledgeSequenceSchemaInvalidError extends TypeError {
  constructor(
    readonly path: string,
    message: string,
  ) {
    super(`Knowledge ${path} ${message}`);
    this.name = 'KnowledgeSequenceSchemaInvalidError';
  }
}

/**
 * A sequence item write came without `resolvedSchema`. Pass the schema the sequence's `itemSchema`
 * names, resolved from config, or `null` for free-form. Nothing was written.
 */
export class KnowledgeSchemaRequiredError extends TypeError {
  constructor() {
    super(
      'A sequence item write needs resolvedSchema: the schema its itemSchema names, or null for free-form properties.',
    );
    this.name = 'KnowledgeSchemaRequiredError';
  }
}

function schemaInvalid(path: string, message: string): never {
  throw new KnowledgeSequenceSchemaInvalidError(path, message);
}

function checkKeys(value: object, allowed: string[], path: string): void {
  for (const key of Object.keys(value))
    if (!allowed.includes(key)) schemaInvalid(path, `takes no ${JSON.stringify(key)}.`);
}

function checkDescription(value: unknown, path: string): void {
  if (value === undefined) return;
  if (typeof value !== 'string' || value.length > MAX_KNOWLEDGE_SEQUENCE_ITEM_TYPE_DESCRIPTION) {
    schemaInvalid(path, `must be a string of at most ${MAX_KNOWLEDGE_SEQUENCE_ITEM_TYPE_DESCRIPTION} characters.`);
  }
}

function checkPropertySchema(value: unknown, path: string): void {
  if (!value || typeof value !== 'object' || Array.isArray(value)) schemaInvalid(path, 'must be an object.');
  const property = value as Record<string, unknown>;
  checkDescription(property.description, `${path}.description`);
  switch (property.type) {
    case 'string':
    case 'number': {
      checkKeys(property, ['type', 'enum', 'description'], path);
      if (property.enum === undefined) return;
      if (
        !Array.isArray(property.enum) ||
        property.enum.length === 0 ||
        !property.enum.every(entry =>
          property.type === 'string' ? typeof entry === 'string' : typeof entry === 'number' && Number.isFinite(entry),
        )
      ) {
        schemaInvalid(`${path}.enum`, `must be a non-empty list of ${property.type}s.`);
      }
      return;
    }
    case 'boolean':
    case 'date':
      checkKeys(property, ['type', 'description'], path);
      return;
    case 'array': {
      checkKeys(property, ['type', 'items', 'maxItems', 'description'], path);
      const items = property.items as Record<string, unknown> | undefined;
      if (!items || typeof items !== 'object' || (items.type !== 'string' && items.type !== 'number')) {
        schemaInvalid(`${path}.items`, "must be { type: 'string' } or { type: 'number' }.");
      }
      checkKeys(items, ['type'], `${path}.items`);
      const { maxItems } = property;
      if (
        maxItems !== undefined &&
        (!Number.isInteger(maxItems) ||
          (maxItems as number) < 0 ||
          (maxItems as number) > MAX_KNOWLEDGE_SEQUENCE_SCHEMA_ARRAY_ITEMS)
      ) {
        schemaInvalid(
          `${path}.maxItems`,
          `must be a whole number from 0 to ${MAX_KNOWLEDGE_SEQUENCE_SCHEMA_ARRAY_ITEMS}.`,
        );
      }
      return;
    }
    default:
      schemaInvalid(`${path}.type`, "must be 'string', 'number', 'boolean', 'date' or 'array'.");
  }
}

function checkPropertiesSchema(value: unknown, path: string): void {
  if (!value || typeof value !== 'object' || Array.isArray(value)) schemaInvalid(path, 'must be an object.');
  const schema = value as Record<string, unknown>;
  checkKeys(schema, ['type', 'properties', 'required'], path);
  if (schema.type !== 'object') schemaInvalid(`${path}.type`, "must be 'object'.");
  const properties = schema.properties;
  if (!properties || typeof properties !== 'object' || Array.isArray(properties)) {
    schemaInvalid(`${path}.properties`, 'must be an object.');
  }
  const keys = Object.keys(properties);
  if (keys.length > MAX_KNOWLEDGE_SEQUENCE_SCHEMA_PROPERTIES) {
    schemaInvalid(`${path}.properties`, `are at most ${MAX_KNOWLEDGE_SEQUENCE_SCHEMA_PROPERTIES}.`);
  }
  for (const key of keys)
    checkPropertySchema((properties as Record<string, unknown>)[key], `${path}.properties.${key}`);
  if (schema.required !== undefined) {
    if (
      !Array.isArray(schema.required) ||
      !schema.required.every(key => typeof key === 'string' && keys.includes(key))
    ) {
      schemaInvalid(`${path}.required`, 'must list keys of properties.');
    }
  }
}

function checkDeclarationSize(value: unknown, path: string): void {
  if (new TextEncoder().encode(JSON.stringify(value)).length > MAX_KNOWLEDGE_SEQUENCE_DECLARATION_BYTES) {
    schemaInvalid(path, `is at most ${MAX_KNOWLEDGE_SEQUENCE_DECLARATION_BYTES} bytes as JSON.`);
  }
}

/**
 * Checks one property schema (plain JSON, the schema subset, the limits) and returns it with absent
 * parts left out. `path` prefixes error paths, e.g. `propertySchemas.slack-message`.
 * Refuses with {@link KnowledgeSequenceSchemaInvalidError}.
 */
export function checkKnowledgeSchema(input: unknown, path = 'schema'): KnowledgePropertySchema {
  if (!isPlainDataObject(input)) schemaInvalid(path, 'must be a plain JSON object.');
  const schema = input as Record<string, unknown>;
  checkKeys(schema, ['description', 'propertiesSchema', 'types', 'strict', 'revision'], path);
  const { strict, revision } = schema;
  if (strict !== undefined && typeof strict !== 'boolean') schemaInvalid(`${path}.strict`, 'must be a boolean.');
  if (revision !== undefined && (typeof revision !== 'string' || !revision.trim()))
    schemaInvalid(`${path}.revision`, 'must be a non-empty string.');
  for (const key of ['propertiesSchema', 'types'] as const) {
    if (schema[key] != null) checkDeclarationJson(schema[key], `${path}.${key}`, 'must be plain JSON.');
  }
  if (schema.description !== undefined) {
    if (
      typeof schema.description !== 'string' ||
      schema.description.length > MAX_KNOWLEDGE_PROPERTY_SCHEMA_DESCRIPTION
    ) {
      schemaInvalid(
        `${path}.description`,
        `must be a string of at most ${MAX_KNOWLEDGE_PROPERTY_SCHEMA_DESCRIPTION} characters.`,
      );
    }
  }
  const { propertiesSchema, types } = schema;
  if (propertiesSchema != null) {
    checkDeclarationSize(propertiesSchema, `${path}.propertiesSchema`);
    checkPropertiesSchema(propertiesSchema, `${path}.propertiesSchema`);
  }
  if (types != null) {
    if (typeof types !== 'object' || Array.isArray(types))
      schemaInvalid(`${path}.types`, 'must be a plain JSON object.');
    checkDeclarationSize(types, `${path}.types`);
    const keys = Object.keys(types);
    if (keys.length > MAX_KNOWLEDGE_SEQUENCE_ITEM_TYPES) {
      schemaInvalid(`${path}.types`, `are at most ${MAX_KNOWLEDGE_SEQUENCE_ITEM_TYPES}.`);
    }
    for (const key of keys) {
      const at = `${path}.types.${key}`;
      if (!KNOWLEDGE_SEQUENCE_ITEM_TYPE.test(key)) schemaInvalid(at, 'must be keyed by an item type key.');
      const entry = (types as Record<string, unknown>)[key];
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) schemaInvalid(at, 'must be an object.');
      const declared = entry as Record<string, unknown>;
      checkKeys(declared, ['label', 'description', 'propertiesSchema', 'sensitive'], at);
      if (declared.sensitive !== undefined && declared.sensitive !== true)
        schemaInvalid(`${at}.sensitive`, 'must be true.');
      if (
        declared.label !== undefined &&
        (typeof declared.label !== 'string' || declared.label.length > MAX_KNOWLEDGE_SEQUENCE_ITEM_TYPE_LABEL)
      ) {
        schemaInvalid(
          `${at}.label`,
          `must be a string of at most ${MAX_KNOWLEDGE_SEQUENCE_ITEM_TYPE_LABEL} characters.`,
        );
      }
      checkDescription(declared.description, `${at}.description`);
      if (declared.propertiesSchema !== undefined)
        checkPropertiesSchema(declared.propertiesSchema, `${at}.propertiesSchema`);
    }
  }
  return {
    ...(strict !== undefined ? { strict } : {}),
    ...(revision !== undefined ? { revision } : {}),
    ...(schema.description !== undefined ? { description: schema.description as string } : {}),
    ...(propertiesSchema != null ? { propertiesSchema: propertiesSchema as KnowledgeSequencePropertiesSchema } : {}),
    ...(types != null ? { types: types as KnowledgeSequenceItemTypes } : {}),
  };
}

/** Refuses a property schema name that breaks {@link KNOWLEDGE_SCHEMA_NAME}. */
export function checkKnowledgeSchemaName(name: unknown, path = 'itemSchema'): asserts name is string {
  if (typeof name !== 'string' || !KNOWLEDGE_SCHEMA_NAME.test(name)) {
    schemaInvalid(
      path,
      'must be a schema name: lowercase letters, digits, "_" or "-", starting with a letter or digit, at most 64.',
    );
  }
}

/** Refuses an `itemSchema` that is neither a schema name nor `<importer id>/<name>` ({@link KNOWLEDGE_SCHEMA_REF}). */
export function checkKnowledgeSchemaRef(name: unknown, path = 'itemSchema'): asserts name is string {
  if (typeof name !== 'string' || !KNOWLEDGE_SCHEMA_REF.test(name)) {
    schemaInvalid(
      path,
      'must be a schema name (lowercase letters, digits, "_" or "-", starting with a letter or digit, at most 64), or "<importer id>/<name>" for a schema an importer declares.',
    );
  }
}

/**
 * Checks a whole `propertySchemas` map: at most {@link MAX_KNOWLEDGE_PROPERTY_SCHEMAS} entries, each
 * named by {@link KNOWLEDGE_SCHEMA_NAME} and passing {@link checkKnowledgeSchema}.
 */
export function checkKnowledgeSchemas(input: unknown): Record<string, KnowledgePropertySchema> {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    schemaInvalid('propertySchemas', 'must be a plain object keyed by schema name.');
  }
  const names = Object.keys(input);
  if (names.length > MAX_KNOWLEDGE_PROPERTY_SCHEMAS) {
    schemaInvalid('propertySchemas', `are at most ${MAX_KNOWLEDGE_PROPERTY_SCHEMAS}.`);
  }
  const out: Record<string, KnowledgePropertySchema> = {};
  for (const name of names) {
    checkKnowledgeSchemaName(name, `propertySchemas.${name}`);
    out[name] = checkKnowledgeSchema((input as Record<string, unknown>)[name], `propertySchemas.${name}`);
  }
  return out;
}

/**
 * The one properties schema a record's properties must meet: its type's when the schema declares that
 * type with one; the schema's own `propertiesSchema` for an untyped record; otherwise none (free-form).
 */
export function knowledgePropertiesSchemaFor(
  resolvedSchema: KnowledgePropertySchema | null,
  type: string | null,
): KnowledgeSequencePropertiesSchema | null {
  if (!resolvedSchema) return null;
  if (type === null) return resolvedSchema.propertiesSchema ?? null;
  return resolvedSchema.types?.[type]?.propertiesSchema ?? null;
}

function checkItemProperties(
  schema: KnowledgeSequencePropertiesSchema,
  type: string | null,
  properties: Record<string, unknown> | null,
): void {
  const required = new Set(schema.required ?? []);
  for (const [key, property] of Object.entries(schema.properties)) {
    const fail = (problem: string): never => {
      throw new KnowledgeSequenceItemPropertiesError(type, key, problem);
    };
    if (!properties || !Object.hasOwn(properties, key)) {
      if (required.has(key)) fail('is required');
      continue;
    }
    const value = properties[key];
    switch (property.type) {
      case 'string':
      case 'number':
        if (property.type === 'string' ? typeof value !== 'string' : typeof value !== 'number') {
          fail(`must be a ${property.type}`);
        }
        if (property.enum && !(property.enum as unknown[]).includes(value)) fail('is not one of its allowed values');
        break;
      case 'boolean':
        if (typeof value !== 'boolean') fail('must be a boolean');
        break;
      case 'date':
        if (typeof value !== 'string' || !parseKnowledgeSequenceTime(value)) fail('must be an ISO 8601 date');
        break;
      case 'array': {
        const max = property.maxItems ?? MAX_KNOWLEDGE_SEQUENCE_SCHEMA_ARRAY_ITEMS;
        if (!Array.isArray(value)) fail(`must be a list of ${property.items.type}s`);
        if ((value as unknown[]).length > max) fail(`takes at most ${max} entries`);
        if (!(value as unknown[]).every(entry => typeof entry === property.items.type)) {
          fail(`must be a list of ${property.items.type}s`);
        }
        break;
      }
    }
  }
}

/**
 * Checks a record's properties against the properties schema that applies to it
 * ({@link knowledgePropertiesSchemaFor}). `resolvedSchema` is the schema body, null for free-form.
 * Refuses with {@link KnowledgeSequenceItemPropertiesError}.
 */
export function checkKnowledgeProperties(input: {
  resolvedSchema: KnowledgePropertySchema | null;
  type: string | null;
  properties: Record<string, unknown> | null;
}): void {
  const schema = knowledgePropertiesSchemaFor(input.resolvedSchema, input.type);
  if (input.resolvedSchema?.strict) {
    if (!input.type || !schema || !Object.hasOwn(input.resolvedSchema.types ?? {}, input.type)) {
      throw Object.assign(
        new KnowledgeSequenceItemPropertiesError(
          input.type,
          'type',
          'requires a declared type with a properties schema',
        ),
        { invalidType: true },
      );
    }
    for (const key of Object.keys(input.properties ?? {})) {
      if (!Object.hasOwn(schema.properties, key))
        throw new KnowledgeSequenceItemPropertiesError(input.type, key, 'is not declared');
    }
  }
  if (schema) checkItemProperties(schema, input.type, input.properties);
}

/** Refuses a declaration part that isn't plain JSON or nests too deep. */
/** A plain object whose own keys are all enumerable string data properties, so reading them runs no code. */
function isPlainDataObject(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) return false;
  return Reflect.ownKeys(value).every(key => {
    const descriptor = Object.getOwnPropertyDescriptor(value, key)!;
    return typeof key === 'string' && descriptor.enumerable && 'value' in descriptor;
  });
}

function checkDeclarationJson(value: unknown, path: string, message: string): void {
  const json = isJsonValue(value, MAX_KNOWLEDGE_SEQUENCE_JSON_DEPTH);
  if (json === 'too-deep') schemaInvalid(path, `nests at most ${MAX_KNOWLEDGE_SEQUENCE_JSON_DEPTH} levels.`);
  if (!json) schemaInvalid(path, message);
}

/** @internal JSONB stores can reorder object keys. Array order is significant. */
export function knowledgeSchemaFingerprint(schema: KnowledgePropertySchema): string {
  const canonical = JSON.stringify({ ...schema, strict: schema.strict ?? false }, (_, value) =>
    value && typeof value === 'object' && !Array.isArray(value)
      ? Object.fromEntries(
          Object.keys(value)
            .sort()
            .map(key => [key, value[key]]),
        )
      : value,
  );
  return createHash('sha256').update(canonical).digest('hex');
}

/** @internal Registration metadata belongs to the store, not to declarations. */
export function readKnowledgeRegistration(input: unknown, path: string): KnowledgePropertySchema {
  if (!isPlainDataObject(input)) schemaInvalid(path, 'must be a plain JSON object.');
  const { version, fingerprint, ...body } = input;
  const schema = checkKnowledgeSchema(body, path);
  if (schema.revision !== undefined || version !== undefined || fingerprint !== undefined) {
    if (version !== 1 || !schema.revision || fingerprint !== knowledgeSchemaFingerprint(schema)) {
      schemaInvalid(path, 'has an unsupported version or invalid definition fingerprint.');
    }
  }
  return schema;
}

/** JSON values compared regardless of key order, so a schema read back from a store matches the one saved. */
function sameJson(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object' || Array.isArray(a) !== Array.isArray(b)) return false;
  if (Array.isArray(a)) {
    const other = b as unknown[];
    return a.length === other.length && a.every((value, index) => sameJson(value, other[index]));
  }
  const left = a as Record<string, unknown>;
  const right = b as Record<string, unknown>;
  const keys = Object.keys(left).filter(key => left[key] !== undefined);
  return (
    keys.length === Object.keys(right).filter(key => right[key] !== undefined).length &&
    keys.every(key => Object.hasOwn(right, key) && sameJson(left[key], right[key]))
  );
}

/**
 * The properties schema to store when an importer declares `next` over `before`, or null when stored
 * records may no longer meet it. Only optional properties can be added. Ones `next` leaves out are
 * kept, so an older version of the importer can run after a newer one.
 */
function addOptionalProperties(
  before: KnowledgeSequencePropertiesSchema | null | undefined,
  next: KnowledgeSequencePropertiesSchema | null | undefined,
): KnowledgeSequencePropertiesSchema | undefined | null {
  if (!before) return next?.required?.length ? null : (next ?? undefined);
  if (!next) return before.required?.length ? null : before;
  const required = [...new Set(before.required)].sort();
  if (!sameJson(required, [...new Set(next.required)].sort())) return null;
  for (const [key, property] of Object.entries(next.properties)) {
    if (Object.hasOwn(before.properties, key) && !sameJson(before.properties[key], property)) return null;
  }
  return { ...before, properties: { ...before.properties, ...next.properties } };
}

function riskyPropertyChanges(
  at: string,
  before: KnowledgeSequencePropertiesSchema | null | undefined,
  next: KnowledgeSequencePropertiesSchema | null | undefined,
): string[] {
  if (before && !next) return [`${at} removed its properties schema`];
  const changes: string[] = [];
  for (const [key, was] of Object.entries(before?.properties ?? {})) {
    const now = next && Object.hasOwn(next.properties, key) ? next.properties[key]! : undefined;
    const name = `${at} property "${key}"`;
    if (!now) {
      changes.push(`${name} was removed`);
      continue;
    }
    if (was.type !== now.type || (was.type === 'array' && now.type === 'array' && was.items.type !== now.items.type)) {
      changes.push(`${name} changed type`);
      continue;
    }
    const allowed = 'enum' in now ? (now.enum as unknown[] | undefined) : undefined;
    const had = 'enum' in was ? (was.enum as unknown[] | undefined) : undefined;
    if (allowed && !had?.every(value => allowed.includes(value))) changes.push(`${name} allows fewer values`);
    const most = (property: KnowledgeSequencePropertySchema) =>
      (property.type === 'array' ? property.maxItems : undefined) ?? MAX_KNOWLEDGE_SEQUENCE_SCHEMA_ARRAY_ITEMS;
    if (most(now) < most(was)) changes.push(`${name} allows fewer items`);
  }
  for (const key of new Set(next?.required)) {
    if (!before?.required?.includes(key)) changes.push(`${at} property "${key}" is now required`);
  }
  return changes;
}

/**
 * What changed between two definitions of a schema that records saved under `before` may not meet,
 * or that changes who can read them. Empty when every record that fits `before` is expected to fit
 * `next`: a flexible record can still hold an undeclared value that a new property refuses. A
 * property whose meaning changes and whose shape doesn't can't be found. @internal
 */
export function riskyKnowledgeSchemaChanges(before: KnowledgePropertySchema, next: KnowledgePropertySchema): string[] {
  const changes: string[] = [];
  if (Boolean(before.strict) !== Boolean(next.strict)) changes.push('strict changed');
  changes.push(...riskyPropertyChanges('propertiesSchema', before.propertiesSchema, next.propertiesSchema));
  for (const [type, was] of Object.entries(before.types ?? {})) {
    const at = `types.${type}`;
    const now = next.types && Object.hasOwn(next.types, type) ? next.types[type]! : undefined;
    if (!now) {
      changes.push(`${at} was removed`);
      continue;
    }
    if (Boolean(was.sensitive) !== Boolean(now.sensitive)) changes.push(`${at} changed sensitive`);
    changes.push(...riskyPropertyChanges(at, was.propertiesSchema, now.propertiesSchema));
  }
  if (!before.strict) {
    for (const [type, now] of Object.entries(next.types ?? {})) {
      if (now.sensitive && !Object.hasOwn(before.types ?? {}, type))
        changes.push(`types.${type} is newly declared as sensitive`);
    }
  }
  return changes;
}

/**
 * `next` with every type `before` marks sensitive still marked, and still there. Pages of an earlier
 * revision keep their type, so another revision must not open them to more readers.
 */
function keepSensitiveTypes(before: KnowledgePropertySchema, next: KnowledgePropertySchema): KnowledgePropertySchema {
  const types = Object.entries(before.types ?? {})
    .filter(([, type]) => type.sensitive)
    .map(([key, type]) => {
      const kept = next.types && Object.hasOwn(next.types, key) ? next.types[key]! : type;
      return [key, { ...kept, sensitive: true as const }] as const;
    });
  return types.length ? { ...next, types: { ...next.types, ...Object.fromEntries(types) } } : next;
}

/**
 * `next` saved over `before` under the same revision: it can add types and optional properties, and
 * keeps the ones it leaves out. Any other change to what records hold is refused.
 */
function growKnowledgeSchema(
  before: KnowledgePropertySchema,
  next: KnowledgePropertySchema,
  path: string,
): KnowledgePropertySchema {
  if (Boolean(before.strict) !== Boolean(next.strict))
    schemaInvalid(path, 'can only change strict under a new revision.');
  const propertiesSchema = addOptionalProperties(before.propertiesSchema, next.propertiesSchema);
  if (propertiesSchema === null) {
    schemaInvalid(
      `${path}.propertiesSchema`,
      'can only gain optional properties; declare other changes under a new revision instead.',
    );
  }
  const types: NonNullable<KnowledgePropertySchema['types']> = {};
  for (const [type, declared] of Object.entries(before.types ?? {})) {
    if (declared === null || typeof declared !== 'object' || Array.isArray(declared)) continue;
    const nextType = next.types && Object.hasOwn(next.types, type) ? next.types[type] : undefined;
    if (!nextType) {
      types[type] = declared;
      continue;
    }
    const typeSchema = addOptionalProperties(declared.propertiesSchema, nextType.propertiesSchema);
    if (typeSchema === null) {
      schemaInvalid(
        `${path}.types.${type}.propertiesSchema`,
        'can only gain optional properties; declare other changes under a new revision or as a new type instead.',
      );
    }
    types[type] = {
      ...nextType,
      ...(typeSchema && { propertiesSchema: typeSchema }),
      // Kept once declared, like the properties.
      ...(declared.sensitive && { sensitive: true as const }),
    };
  }
  return {
    ...next,
    ...(propertiesSchema && { propertiesSchema }),
    ...((before.types || next.types) && { types: { ...next.types, ...types } }),
  };
}

/** `next` saved over the definitions its revision already has: they stay what that revision means. */
function reuseKnowledgeRevision(
  used: KnowledgePropertySchema[],
  next: KnowledgePropertySchema,
  path: string,
): KnowledgePropertySchema {
  try {
    return used.reduce((merged, before) => growKnowledgeSchema(before, merged, path), next);
  } catch (error) {
    if (!(error instanceof KnowledgeSequenceSchemaInvalidError)) throw error;
    return schemaInvalid(
      path,
      next.revision
        ? `revision "${next.revision}" already names another definition; choose a new one.`
        : 'already had another definition without a revision; choose a new revision.',
    );
  }
}

/**
 * Plans an importer's schema save over the schemas it saved before (by local name): the ones to
 * write, new or changed. New names, new types, labels, descriptions and new optional properties are
 * saved without reading stored records: each is checked when it is next written. A changed
 * `revision` replaces the definition, whatever else changed, after `replaces` is told the one it
 * replaces; only sensitive types stay. A revision used before keeps its own definitions: they can
 * gain what the same revision always can, and any other shape refuses the save. Any other change to the properties, or a changed `strict`, refuses the whole save with
 * {@link KnowledgeSequenceSchemaInvalidError}. Stored schemas, types and optional properties the
 * importer no longer declares stay; a merged schema that breaks the schema limits (such as the type
 * count) refuses the save too. @internal
 */
export function planKnowledgeImporterSchemas(input: {
  importer: string;
  stored: Record<string, unknown>;
  declared: Record<string, KnowledgePropertySchema>;
  /** Told each definition a new revision replaces; returns every definition stored for the schema. */
  replaces?: (name: string, before: KnowledgePropertySchema) => KnowledgePropertySchema[];
}): Record<string, KnowledgePropertySchema> {
  const write: Record<string, KnowledgePropertySchema> = {};
  /** What the store keeps: a schema with a revision also carries its format version and fingerprint. */
  const registration = (schema: KnowledgePropertySchema) =>
    schema.revision ? { ...schema, version: 1, fingerprint: knowledgeSchemaFingerprint(schema) } : schema;
  for (const [name, next] of Object.entries(input.declared)) {
    const path = `propertySchemas.${input.importer}/${name}`;
    const stored = Object.hasOwn(input.stored, name) ? input.stored[name] : undefined;
    if (next.revision && !Object.hasOwn(input.stored, name)) {
      write[name] = registration(next);
      continue;
    }
    let before: KnowledgePropertySchema;
    if (
      next.revision ||
      (isPlainDataObject(stored) && ['revision', 'version', 'fingerprint'].some(key => Object.hasOwn(stored, key)))
    ) {
      before = readKnowledgeRegistration(stored, path);
      if (before.revision !== next.revision) {
        const used = (input.replaces?.(name, before) ?? []).filter(({ revision }) => revision === next.revision);
        const reused = reuseKnowledgeRevision(used, next, path);
        write[name] = registration(checkKnowledgeSchema(keepSensitiveTypes(before, reused), path));
        continue;
      }
    } else if (stored === null || typeof stored !== 'object' || Array.isArray(stored)) {
      write[name] = next;
      continue;
    } else before = stored as KnowledgePropertySchema;
    const retained = growKnowledgeSchema(before, next, path);
    if (sameJson(before, retained)) continue;
    write[name] = registration(checkKnowledgeSchema(retained, path));
  }
  return write;
}
