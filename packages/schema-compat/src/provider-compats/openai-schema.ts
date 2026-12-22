import type { JSONSchema7, JSONSchema7Definition, JSONSchema7Type, JSONSchema7TypeName } from 'json-schema';
import { mergeAllOfSubschemas } from '../zod-to-json';

/**
 * OpenAI function-tool and structured-output schema rules.
 *
 * Every rule here was checked against live OpenAI requests (Chat Completions and Responses) with and without
 * `strict`, and against the documented subset:
 * @see https://platform.openai.com/docs/guides/structured-outputs#supported-schemas
 *
 * - Without strict mode OpenAI accepts any JSON Schema keyword, but it parses `pattern` as a Python regular
 *   expression, so JavaScript-only regex syntax is rejected and the pattern is removed.
 * - With strict mode every property is required (optional ones become nullable), every object is closed with
 *   `additionalProperties: false`, and keywords strict mode rejects are removed or rewritten.
 *
 * Mastra validates tool arguments against the original schema, so a removed keyword is still enforced.
 */

/** String formats strict mode accepts. Any other format is rejected. */
export const OPENAI_STRICT_STRING_FORMATS = [
  'date-time',
  'time',
  'date',
  'duration',
  'email',
  'hostname',
  'ipv4',
  'ipv6',
  'uuid',
] as const;

/** Keywords strict mode rejects and that have no strict equivalent, so they are removed. */
const STRICT_UNSUPPORTED_KEYWORDS = [
  'not',
  'if',
  'then',
  'else',
  'dependentRequired',
  'dependentSchemas',
  'dependencies',
  'propertyNames',
  'minProperties',
  'maxProperties',
  'unevaluatedProperties',
  'unevaluatedItems',
  'uniqueItems',
  'contains',
  'minContains',
  'maxContains',
  'additionalItems',
] as const;

/** Keywords fine-tuned models (`ft:` model IDs) reject in strict mode. */
const FINE_TUNED_UNSUPPORTED_KEYWORDS = [
  'minLength',
  'maxLength',
  'pattern',
  'format',
  'minimum',
  'maximum',
  'exclusiveMinimum',
  'exclusiveMaximum',
  'multipleOf',
  'patternProperties',
  'minItems',
  'maxItems',
] as const;

/** Strict mode allows at most this many object properties in one schema. */
export const OPENAI_STRICT_MAX_PROPERTIES = 5000;
/** Strict mode allows at most this many levels of nested objects, counting the root object. */
export const OPENAI_STRICT_MAX_NESTING = 10;
/** Chat Completions strict mode allows at most this many enum values in a schema, counting every enum and `$defs`. */
export const OPENAI_STRICT_MAX_ENUM_VALUES = 1000;

/** A value of any type, for positions where strict mode needs a typed schema (array items, `anyOf` branches). */
const ANY_VALUE_SCHEMA: JSONSchema7 = { type: ['string', 'number', 'boolean', 'null'] };

export interface OpenAIJSONSchemaOptions {
  /** Apply the strict-mode rules. */
  strict: boolean;
  /** The model is fine-tuned (`ft:` model ID), which rejects length, range, pattern and format keywords. */
  fineTuned?: boolean;
  /** Throw when the schema is larger than strict mode allows. Off for providers without OpenAI's limits. */
  enforceLimits?: boolean;
  /** The request goes to the Responses API, which has no limit on enum values. */
  responsesApi?: boolean;
}

/** Marks an array of `{ key, value }` entries that strict mode sends in place of a map. */
const ENTRIES_MARKER = 'x-entries';
/** Marks a root object that strict mode sends in place of a root map, holding its entries in `entries`. */
const ROOT_MAP_MARKER = 'x-root-map';

/** Thrown when a strict schema is larger or deeper than OpenAI strict mode allows, or has a map it cannot express. */
export class OpenAISchemaLimitError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'OpenAISchemaLimitError';
  }
}

/**
 * Describes how a regular expression parses for OpenAI.
 * `pythonIncompatible`: OpenAI rejects it in every mode ("is not a 'regex'").
 * `strictUnsupported`: strict mode also rejects it (lookaround, word boundaries, backreferences).
 */
export function classifyOpenAIPattern(pattern: string): { pythonIncompatible: boolean; strictUnsupported: boolean } {
  let pythonIncompatible = false;
  let strictUnsupported = false;
  let inClass = false;

  for (let i = 0; i < pattern.length; i++) {
    const char = pattern[i];
    if (char === '\\') {
      const next = pattern[i + 1];
      const after = pattern[i + 2];
      if ((next === 'p' || next === 'P' || next === 'u') && after === '{') pythonIncompatible = true;
      if (next === 'k' && after === '<') pythonIncompatible = true;
      if (!inClass && (next === 'b' || next === 'B')) strictUnsupported = true;
      if (!inClass && next !== undefined && next >= '1' && next <= '9') strictUnsupported = true;
      i++;
      continue;
    }
    if (inClass) {
      if (char === ']') inClass = false;
      continue;
    }
    if (char === '[') {
      inClass = true;
      continue;
    }
    if (char === '(' && pattern[i + 1] === '?') {
      const kind = pattern[i + 2];
      if (kind === '=' || kind === '!') strictUnsupported = true;
      if (kind === '<') {
        const sub = pattern[i + 3];
        if (sub === '=' || sub === '!') strictUnsupported = true;
        else pythonIncompatible = true;
      }
    }
  }

  return { pythonIncompatible, strictUnsupported };
}

/**
 * Returns a copy of `schema` that OpenAI accepts, following {@link OpenAIJSONSchemaOptions}.
 * Strict output marks optional properties that did not already allow null in `x-optional`, so a `null` sent for them can be read as "left out".
 * The marker is for validation only: remove it with {@link withoutMastraMarkers} before sending the schema.
 */
export function toOpenAIJSONSchema(schema: JSONSchema7, options: OpenAIJSONSchemaOptions): JSONSchema7 {
  const copy = structuredClone(schema);
  rootToObject(copy);
  prepareInput(copy, schema, { cache: new Map(), active: new Set(), cycles: 0, remaining: 10_000 });
  if (!options.strict) return copy;

  const result = toStrictNode(wrapRootMap(copy), 'root', options) as JSONSchema7;
  if (options.enforceLimits) {
    checkStrictLimits(result, options);
  }
  return result;
}

/**
 * OpenAI requires the root to be `type: "object"` in every mode. A root union of objects (for example
 * `z.discriminatedUnion()`) becomes one object holding every branch's properties; a property is required only
 * when every branch requires it, and one defined differently across branches accepts any of its definitions.
 * Validation still checks the original union.
 */
function rootToObject(root: JSONSchema7): void {
  if (root.type !== undefined) return;
  const branches = Array.isArray(root.anyOf) ? root.anyOf : Array.isArray(root.oneOf) ? root.oneOf : undefined;
  if (!branches) {
    if (isSchemaObject(root.properties)) root.type = 'object';
    return;
  }
  if (!branches.length || !branches.every(branch => isSchemaObject(branch) && hasType(branch, 'object'))) return;

  const definitions = new Map<string, JSONSchema7Definition[]>();
  let required: Set<string> | undefined;
  for (const branch of branches as JSONSchema7[]) {
    for (const [key, value] of Object.entries(branch.properties ?? {})) {
      const known = definitions.get(key) ?? [];
      if (!known.some(existing => JSON.stringify(existing) === JSON.stringify(value))) known.push(value);
      definitions.set(key, known);
    }
    const branchRequired = new Set(branch.required ?? []);
    required = required ? new Set([...required].filter(key => branchRequired.has(key))) : branchRequired;
  }

  delete root.anyOf;
  delete root.oneOf;
  root.type = 'object';
  root.properties = Object.fromEntries(
    [...definitions].map(([key, values]) => [key, values.length === 1 ? values[0]! : { anyOf: values }]),
  );
  root.required = [...(required ?? [])];
  if ((branches as JSONSchema7[]).every(branch => branch.additionalProperties === false)) {
    root.additionalProperties = false;
  }
}

const SUBSCHEMA_MAP_KEYWORDS = ['properties', 'patternProperties', 'dependentSchemas', '$defs', 'definitions'] as const;
const SUBSCHEMA_KEYWORDS = [
  'additionalProperties',
  'items',
  'additionalItems',
  'contains',
  'not',
  'if',
  'then',
  'else',
  'propertyNames',
] as const;
const SUBSCHEMA_LIST_KEYWORDS = ['anyOf', 'oneOf', 'allOf', 'prefixItems', 'items'] as const;

/**
 * Mastra's own markers, used to read the model's arguments: `x-optional`, `x-entries` and `x-root-map` (added by
 * {@link toOpenAIJSONSchema}) and `x-date` (added when a date schema is converted). They are not part of the user's schema, so they are not sent.
 */
const MASTRA_MARKERS = ['x-optional', 'x-date', ENTRIES_MARKER, ROOT_MAP_MARKER] as const;

/** Returns a copy of `schema` without Mastra's validation markers, ready to send. */
export function withoutMastraMarkers(schema: JSONSchema7, markers: readonly string[] = MASTRA_MARKERS): JSONSchema7 {
  const copy = structuredClone(schema);
  const strip = (node: JSONSchema7) => {
    for (const marker of markers) delete (node as Record<string, unknown>)[marker];
    forEachSubschema(node, strip);
  };
  strip(copy);
  return copy;
}

function forEachSubschema(node: JSONSchema7, visit: (child: JSONSchema7) => void, skipDefinitions = false): void {
  const record = node as Record<string, unknown>;
  for (const keyword of SUBSCHEMA_MAP_KEYWORDS) {
    if (skipDefinitions && (keyword === '$defs' || keyword === 'definitions')) continue;
    const map = record[keyword];
    if (map && typeof map === 'object') {
      for (const child of Object.values(map)) if (isSchemaObject(child)) visit(child);
    }
  }
  for (const keyword of SUBSCHEMA_KEYWORDS) {
    if (isSchemaObject(record[keyword])) visit(record[keyword] as JSONSchema7);
  }
  for (const keyword of SUBSCHEMA_LIST_KEYWORDS) {
    const list = record[keyword];
    if (Array.isArray(list)) for (const child of list) if (isSchemaObject(child)) visit(child);
  }
}

function isSchemaObject(value: unknown): value is JSONSchema7 {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function isPrimitive(value: unknown): boolean {
  return value === null || typeof value !== 'object';
}

interface NullabilityWalk {
  cache: Map<JSONSchema7, boolean>;
  active: Set<JSONSchema7>;
  cycles: number;
  remaining: number;
}

/** Keywords OpenAI rejects with or without strict mode: JavaScript-only regex syntax, and object or array enum values. */
function prepareInput(node: JSONSchema7, root: JSONSchema7, walk: NullabilityWalk): void {
  if (node.$ref?.startsWith('#')) localRefTarget(node.$ref, root);
  // Filtering constants or enums inside a constraint can change whether it accepts null.
  // Record omission on the original properties, before descending into them.
  if (node.properties) {
    const required = new Set(node.required);
    (node as Record<string, unknown>)['x-optional'] = Object.entries(node.properties)
      .filter(([key, child]) => !required.has(key) && !acceptsNull(child, root, walk))
      .map(([key]) => key);
  }

  if (typeof node.pattern === 'string' && classifyOpenAIPattern(node.pattern).pythonIncompatible) {
    addNote(node, patternNote(node.pattern));
    delete node.pattern;
  }
  if (node.const !== undefined && !isPrimitive(node.const)) delete node.const;
  if (Array.isArray(node.enum) && !node.enum.every(isPrimitive)) delete node.enum;
  forEachSubschema(node, child => prepareInput(child, root, walk));
}

function hasType(node: JSONSchema7, type: JSONSchema7TypeName): boolean {
  return Array.isArray(node.type) ? node.type.includes(type) : node.type === type;
}

function typeOfValue(value: JSONSchema7Type): JSONSchema7TypeName {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'array';
  if (typeof value === 'number') return Number.isInteger(value) ? 'integer' : 'number';
  return typeof value as JSONSchema7TypeName;
}

type Position = 'root' | 'property' | 'other';

export function localRefTarget(ref: string, root: JSONSchema7): unknown {
  let target: unknown = root;
  // `#` is the root; after `#/`, every token counts, including an empty one (a definition named '').
  const tokens = ref === '#' ? [] : ref.startsWith('#/') ? ref.slice(2).split('/') : null;
  if (!tokens) return undefined;
  for (const part of tokens) {
    let key: string;
    try {
      key = decodeURIComponent(part).replace(/~1/g, '/').replace(/~0/g, '~');
    } catch {
      throw new OpenAISchemaLimitError('Invalid local reference encoding in the tool schema.');
    }
    target = target && typeof target === 'object' ? (target as Record<string, unknown>)[key] : undefined;
  }
  return target;
}

function countNullabilityCheck(walk: NullabilityWalk, depth: number): void {
  if (depth >= 128 || --walk.remaining < 0) {
    throw new OpenAISchemaLimitError('Cannot determine nullability. Simplify the schema references or enum values.');
  }
}

// Check the input schema before strict mode adds null as an omission sentinel.
function acceptsNull(schema: JSONSchema7Definition, root: JSONSchema7, walk: NullabilityWalk, depth = 0): boolean {
  countNullabilityCheck(walk, depth);
  if (typeof schema === 'boolean') return schema;
  const accepts = (branch: JSONSchema7Definition) => acceptsNull(branch, root, walk, depth + 1);
  if (schema.$ref) {
    const target = localRefTarget(schema.$ref, root);
    if (typeof target === 'boolean') return target;
    if (!isSchemaObject(target)) return false;
    const cached = walk.cache.get(target);
    if (cached !== undefined) return cached;
    // A back edge cannot prove nullability. Other branches can still allow null, so
    // don't reuse a result that depended on an unfinished definition.
    if (walk.active.has(target)) {
      walk.cycles++;
      return false;
    }
    const cycles = walk.cycles;
    walk.active.add(target);
    const result = accepts(target);
    walk.active.delete(target);
    if (cycles === walk.cycles) walk.cache.set(target, result);
    return result;
  }
  if (schema.type !== undefined && !hasType(schema, 'null')) return false;
  if (schema.const !== undefined && schema.const !== null) return false;
  if (schema.enum) {
    // Charge each inspected value, stopping at the first null just like includes(null).
    const allowsNull = schema.enum.some(value => {
      countNullabilityCheck(walk, depth);
      return value === null;
    });
    if (!allowsNull) return false;
  }
  if (schema.anyOf && !schema.anyOf.some(accepts)) return false;
  if (schema.oneOf && schema.oneOf.filter(accepts).length !== 1) return false;
  if (schema.allOf && !schema.allOf.every(accepts)) return false;
  if (schema.not !== undefined && accepts(schema.not)) return false;
  if (schema.if !== undefined) {
    const branch = accepts(schema.if) ? schema.then : schema.else;
    if (branch !== undefined) return accepts(branch);
  }
  return true;
}

const OPEN_OBJECT_KEYS = new Set(['type', 'properties', 'required', 'description']);

/** Apply the usual object closure only after merging plain open intersections. */
export function prepareGroqObjects(root: JSONSchema7): void {
  const objects: JSONSchema7[] = [];
  let keptIntersection = false;
  function visit(node: JSONSchema7) {
    if (node.allOf) {
      const { allOf, ...parent } = node;
      const plain = (part: JSONSchema7) => Object.keys(part).every(key => OPEN_OBJECT_KEYS.has(key));
      if (
        allOf.length &&
        plain(parent) &&
        (!parent.type || parent.type === 'object') &&
        allOf.every(part => isSchemaObject(part) && part.type === 'object' && plain(part))
      ) {
        // Conflicting property definitions cannot be represented by one property.
        try {
          mergeAllOfSubschemas(parent, allOf.filter(isSchemaObject));
          if (!parent.required?.some(key => !Object.hasOwn(parent.properties ?? {}, key))) {
            delete node.allOf;
            Object.assign(node, parent);
          }
        } catch {
          // Keep the original conjunction.
        }
      }
      if (node.allOf) keptIntersection = true;
    }
    if (node.type === 'object' && node.properties && node.additionalProperties === undefined) objects.push(node);
    forEachSubschema(node, visit);
  }
  visit(root);
  // Even a definition outside allOf can participate through a reference. Closing
  // it independently would forbid fields required by another branch.
  if (!keptIntersection) for (const object of objects) object.additionalProperties = false;
}

function mergeIntersection(node: JSONSchema7): void {
  if (Array.isArray(node.allOf)) {
    const branches = node.allOf.filter(isSchemaObject);
    delete node.allOf;
    // These markers describe omission, not competing constraints on the whole intersection.
    const optional = new Set<string>();
    for (const part of [node, ...branches]) {
      const marked = part as Record<string, unknown>;
      if (Array.isArray(marked['x-optional'])) {
        for (const key of marked['x-optional']) optional.add(key);
        delete marked['x-optional'];
      }
    }
    mergeAllOfSubschemas(node as JSONSchema7 & Record<string, unknown>, branches);
    for (const key of node.required ?? []) optional.delete(key);
    if (optional.size) Object.assign(node, { 'x-optional': [...optional] });
  }
}

function toStrictNode(
  input: JSONSchema7Definition,
  position: Position,
  options: OpenAIJSONSchemaOptions,
): JSONSchema7Definition {
  if (typeof input === 'boolean') {
    // `true` (any value) is accepted as a property schema but not as array items or an `anyOf` branch.
    return input && position !== 'property' ? { ...ANY_VALUE_SCHEMA } : input;
  }

  const node = input as JSONSchema7 & Record<string, unknown>;

  mergeIntersection(node);
  if (Array.isArray(node.oneOf)) {
    // Strict mode has no `oneOf`; `anyOf` accepts the same values, and validation still checks the original.
    if (!node.anyOf) node.anyOf = node.oneOf;
    delete node.oneOf;
  }
  // A root map is wrapped first (see wrapRootMap), so only maps below the root reach here.
  const map = position === 'root' ? undefined : mapParts(node);
  if (map) return toEntriesNode(node, map, options);

  const notes = describeRemovedConstraints(node, options);
  for (const keyword of STRICT_UNSUPPORTED_KEYWORDS) delete node[keyword];
  if (options.fineTuned) {
    // A fine-tuned model also loses `pattern` and `format`; the string rules below remove them, so a value every
    // model rejects gets the one note every model gets.
    for (const keyword of FINE_TUNED_UNSUPPORTED_KEYWORDS)
      if (keyword !== 'pattern' && keyword !== 'format') delete node[keyword];
  }

  for (const keyword of ['$defs', 'definitions'] as const) {
    const defs = node[keyword];
    if (isSchemaObject(defs)) {
      for (const [name, def] of Object.entries(defs)) {
        (defs as Record<string, JSONSchema7Definition>)[name] = toStrictNode(
          def as JSONSchema7Definition,
          'other',
          options,
        );
      }
    }
  }

  if (node.$ref !== undefined) {
    // Strict mode rejects any keyword next to `$ref`.
    return { $ref: node.$ref };
  }

  if (node.type === undefined && !Array.isArray(node.anyOf)) {
    const values = node.const !== undefined ? [node.const] : Array.isArray(node.enum) ? node.enum : undefined;
    if (values?.length) {
      const types = [...new Set(values.map(value => typeOfValue(value as JSONSchema7Type)))];
      node.type = types.length === 1 ? types[0] : types;
    } else if (position === 'property' && !node.properties) {
      // A schema with no type (for example `z.any()`) is accepted as `true`, which also allows null.
      return true;
    } else if (node.properties) {
      node.type = 'object';
    } else {
      Object.assign(node, ANY_VALUE_SCHEMA);
    }
  }

  if (Array.isArray(node.anyOf)) {
    node.anyOf = node.anyOf.map(branch => toStrictNode(branch, 'other', options));
  }

  if (hasType(node, 'string')) {
    if (
      typeof node.format === 'string' &&
      (options.fineTuned || !(OPENAI_STRICT_STRING_FORMATS as readonly string[]).includes(node.format))
    ) {
      notes.push(formatNote(node.format));
      delete node.format;
    }
    if (typeof node.pattern === 'string') {
      const { pythonIncompatible, strictUnsupported } = classifyOpenAIPattern(node.pattern);
      // No note for a pattern only a fine-tuned model loses: models given one invented or rewrote values to match it.
      if (pythonIncompatible || strictUnsupported) notes.push(patternNote(node.pattern));
      if (pythonIncompatible || strictUnsupported || options.fineTuned) delete node.pattern;
    }
  }
  if (options.fineTuned) {
    delete node.pattern;
    delete node.format;
  }

  if (hasType(node, 'array')) {
    const tuple = Array.isArray(node.prefixItems)
      ? node.prefixItems
      : Array.isArray(node.items)
        ? node.items
        : undefined;
    delete node.prefixItems;
    if (tuple) {
      // Strict mode has no tuples; each position accepts any member type, and validation still checks the order.
      node.items = tuple.length === 1 ? tuple[0] : { anyOf: tuple as JSONSchema7Definition[] };
    }
    node.items = toStrictNode((node.items as JSONSchema7Definition | undefined) ?? true, 'other', options);
  } else {
    delete node.items;
    delete node.prefixItems;
  }

  if (hasType(node, 'object')) {
    const properties = (node.properties ?? {}) as Record<string, JSONSchema7Definition>;
    const required = new Set(Array.isArray(node.required) ? node.required : []);
    for (const [key, value] of Object.entries(properties)) {
      const strictValue = toStrictNode(value, 'property', options);
      if (required.has(key)) {
        properties[key] = strictValue;
      } else {
        properties[key] = withNull(strictValue);
      }
    }
    if (isSchemaObject(node.patternProperties)) {
      for (const [key, value] of Object.entries(node.patternProperties)) {
        node.patternProperties[key] = toStrictNode(value, 'other', options);
      }
    }
    node.properties = properties;
    node.required = Object.keys(properties);
    node.additionalProperties = false;
  } else {
    delete node.properties;
    delete node.required;
    delete node.additionalProperties;
    delete node.patternProperties;
  }

  for (const note of notes) addNote(node, note);
  return node;
}

/**
 * Notes for the constraints strict mode removes from this node, so the model still follows them. Only where a paired
 * live run showed the note helps: number ranges and `dependentRequired` were followed no better with a note.
 */
function describeRemovedConstraints(node: JSONSchema7 & Record<string, unknown>, options: OpenAIJSONSchemaOptions) {
  const notes: string[] = [];
  const json = (value: unknown) => JSON.stringify(isSchemaObject(value) ? withoutMastraMarkers(value) : value);
  if (isSchemaObject(node.if) && (node.then !== undefined || node.else !== undefined)) {
    let note = `If it matches ${json(node.if)}`;
    if (node.then !== undefined) note += `, it must also match ${json(node.then)}`;
    if (node.else !== undefined)
      note += `${node.then !== undefined ? '; otherwise' : ', otherwise'} it must match ${json(node.else)}`;
    notes.push(`${note}.`);
  }
  if (node.not !== undefined) {
    notes.push(
      isSchemaObject(node.not) && 'const' in node.not && Object.keys(node.not).length === 1
        ? `Must not be ${JSON.stringify(node.not.const)}.`
        : `Must not match ${json(node.not)}.`,
    );
  }
  if (node.uniqueItems === true) notes.push('Items must be unique.');
  if (node.contains !== undefined) {
    notes.push(
      isSchemaObject(node.contains) && 'const' in node.contains && Object.keys(node.contains).length === 1
        ? `Must contain at least one item equal to ${JSON.stringify(node.contains.const)}.`
        : `Must contain at least one item matching ${json(node.contains)}.`,
    );
  }
  if (options.fineTuned) {
    const count = (n: number, one: string) => `${n} ${n === 1 ? one : `${one}s`}`;
    if (typeof node.minLength === 'number') notes.push(`At least ${count(node.minLength, 'character')} long.`);
    if (typeof node.maxLength === 'number') notes.push(`At most ${count(node.maxLength, 'character')} long.`);
    if (typeof node.minItems === 'number') notes.push(`At least ${count(node.minItems, 'item')}.`);
    // No maxItems or multipleOf note: models given one changed what the user asked for (dropped an item, rounded a
    // count) rather than send arguments validation rejects.
  }
  return notes;
}

const patternNote = (pattern: string) => `Must match the regular expression ${pattern}.`;
const formatNote = (format: string) =>
  ['uri', 'url', 'uri-reference', 'iri', 'iri-reference'].includes(format)
    ? 'Must be a URI, for example https://example.com/page.'
    : `Must be a valid ${format}.`;

interface MapParts {
  key: JSONSchema7;
  value: JSONSchema7Definition;
}

/**
 * The key and value schemas of a map: an object whose keys are not listed (`z.record()`, `additionalProperties` or a
 * single `patternProperties` entry with no `properties`). Strict mode needs every object to list its keys, so a map
 * is sent as `{ key, value }` entries. Throws for a map that has no single value schema to send that way.
 */
function mapParts(node: JSONSchema7): MapParts | undefined {
  if (!hasType(node, 'object')) return undefined;
  const hasProperties = isSchemaObject(node.properties) && Object.keys(node.properties).length > 0;
  const patterns = isSchemaObject(node.patternProperties) ? Object.entries(node.patternProperties) : [];
  // propertyNames alone constrains keys but leaves their values unrestricted.
  const keysOnly =
    !patterns.length &&
    node.additionalProperties === undefined &&
    (node.propertyNames === true || isSchemaObject(node.propertyNames));
  const additional = isSchemaObject(node.additionalProperties)
    ? node.additionalProperties
    : !hasProperties && (node.additionalProperties === true || keysOnly)
      ? true
      : undefined;
  if (!additional && (!patterns.length || hasProperties)) return undefined;

  const refuse = (what: string) =>
    new OpenAISchemaLimitError(
      `OpenAI strict mode cannot express an object with ${what}. Send the map as its own property, or send the tool without strict mode.`,
    );
  if (hasProperties) throw refuse('both fixed keys and a map of other keys');
  if (additional && patterns.length) throw refuse('both additionalProperties and patternProperties');
  if (patterns.length > 1) throw refuse('more than one patternProperties entry');
  if (patterns.length && node.additionalProperties !== false) throw refuse('a key pattern that permits unmatched keys');

  const keyRules = isSchemaObject(node.propertyNames) ? node.propertyNames : {};
  const keyPattern = patterns[0]?.[0];
  if (keyPattern !== undefined && typeof keyRules.pattern === 'string' && keyRules.pattern !== keyPattern) {
    throw refuse('two key patterns');
  }
  const key: JSONSchema7 = {
    ...keyRules,
    type: 'string',
    ...(keyPattern !== undefined ? { pattern: keyPattern } : {}),
  };
  return { key, value: additional ?? patterns[0]![1] };
}

/**
 * OpenAI needs the root to be an object with fixed keys, so a root map (a tool whose input is a `z.record()`) is sent
 * as `{ entries: [{ key, value }] }`. Reading the arguments unwraps it.
 */
function wrapRootMap(root: JSONSchema7): JSONSchema7 {
  if (!mapParts(root)) return root;
  const { description, title, definitions, $defs, ...map } = root as JSONSchema7 & { $defs?: unknown };
  return {
    ...(definitions !== undefined ? { definitions } : {}),
    ...($defs !== undefined ? { $defs } : {}),
    ...(title !== undefined ? { title } : {}),
    ...(description !== undefined ? { description } : {}),
    type: 'object',
    properties: { entries: { ...map, type: 'object' } },
    required: ['entries'],
    additionalProperties: false,
    [ROOT_MAP_MARKER]: true,
  } as JSONSchema7;
}

/**
 * Whether OpenAI strict mode sends this tool schema's root as a `{ entries }` wrapper, because the whole input is a map.
 * A caller that applies the strict rewrite to a tool built without it can then unwrap the tool call's arguments.
 */
export function isOpenAIStrictRootMap(schema: JSONSchema7): boolean {
  try {
    return !!mapParts(schema);
  } catch {
    return false;
  }
}

/** The value schema of a map schema (an object whose keys are not listed), when it has one to read values against. */
export function mapValueSchema(node: JSONSchema7): JSONSchema7 | undefined {
  try {
    const value = mapParts(node)?.value;
    return isSchemaObject(value) ? value : undefined;
  } catch {
    return undefined;
  }
}

/** The entries schema of a root map wrapped by {@link toOpenAIJSONSchema}. */
export function rootMapEntriesSchema(node: JSONSchema7): JSONSchema7 | undefined {
  if ((node as Record<string, unknown>)[ROOT_MAP_MARKER] !== true) return undefined;
  return (node.properties as Record<string, JSONSchema7>).entries;
}

function toEntriesNode(node: JSONSchema7, map: MapParts, options: OpenAIJSONSchemaOptions): JSONSchema7 {
  const entries: JSONSchema7 & Record<string, unknown> = {
    type: hasType(node, 'null') ? ['array', 'null'] : 'array',
    items: {
      type: 'object',
      properties: {
        key: toStrictNode(map.key, 'other', options),
        value: toStrictNode(map.value, 'property', options),
      },
      required: ['key', 'value'],
      additionalProperties: false,
    },
    [ENTRIES_MARKER]: true,
  };
  if (node.title !== undefined) entries.title = node.title;
  if (node.description !== undefined) entries.description = node.description;
  return entries;
}

/** Only a marked rewrite can turn a list into a map. */
export function entriesValueSchema(node: JSONSchema7): JSONSchema7Definition | undefined {
  if ((node as Record<string, unknown>)[ENTRIES_MARKER] !== true) return undefined;
  const items = node.items as JSONSchema7;
  return (items.properties as Record<string, JSONSchema7Definition>).value;
}

function addNote(node: JSONSchema7, note: string): void {
  node.description = node.description ? `${node.description} ${note}` : note;
}

/** Lets an optional property be sent as `null`, which strict mode needs because every property is required. */
function withNull(schema: JSONSchema7Definition): JSONSchema7Definition {
  // `false` admits no value, so the only way to leave the field out is null.
  if (schema === false) return { type: 'null' };
  if (typeof schema === 'boolean') return schema;
  const node = schema as JSONSchema7 & Record<string, unknown>;

  if (node.$ref !== undefined) {
    return { anyOf: [node, { type: 'null' }] };
  }
  if (Array.isArray(node.anyOf) && !node.anyOf.some(branch => isSchemaObject(branch) && branch.type === 'null')) {
    node.anyOf = [...node.anyOf, { type: 'null' }];
  }
  if (node.type !== undefined && !hasType(node, 'null')) {
    node.type = [...(Array.isArray(node.type) ? node.type : [node.type]), 'null'];
  }
  if (node.const !== undefined) {
    node.enum = [node.const, null];
    delete node.const;
  } else if (Array.isArray(node.enum) && !node.enum.includes(null)) {
    node.enum = [...node.enum, null];
  }
  return node;
}

function checkStrictLimits(schema: JSONSchema7, options: OpenAIJSONSchemaOptions): void {
  // Both limits apply to the root and to each `$defs` entry on its own: definitions do not add to the root's counts.
  const roots = [schema];
  for (const keyword of ['$defs', 'definitions'] as const) {
    const defs = (schema as Record<string, unknown>)[keyword];
    if (isSchemaObject(defs)) for (const def of Object.values(defs)) if (isSchemaObject(def)) roots.push(def);
  }

  const countProperties = (node: JSONSchema7): number => {
    let count = isSchemaObject(node.properties) ? Object.keys(node.properties).length : 0;
    forEachSubschema(node, child => (count += countProperties(child)), true);
    return count;
  };
  const properties = Math.max(...roots.map(countProperties));
  if (properties > OPENAI_STRICT_MAX_PROPERTIES) {
    throw new OpenAISchemaLimitError(
      `OpenAI strict mode allows at most ${OPENAI_STRICT_MAX_PROPERTIES} object properties in a schema; this schema has ${properties}. Split it, or send it without strict mode.`,
    );
  }

  // Nesting counts objects only: arrays and `anyOf` add no level.
  const depthOf = (node: JSONSchema7): number => {
    let deepest = 0;
    const visitChild = (child: JSONSchema7) => {
      deepest = Math.max(deepest, depthOf(child));
    };
    const record = node as Record<string, unknown>;
    for (const keyword of ['properties', 'patternProperties'] as const) {
      const map = record[keyword];
      if (isSchemaObject(map)) for (const child of Object.values(map)) if (isSchemaObject(child)) visitChild(child);
    }
    for (const keyword of ['items', 'additionalProperties'] as const) {
      if (isSchemaObject(record[keyword])) visitChild(record[keyword] as JSONSchema7);
    }
    if (Array.isArray(node.anyOf)) for (const branch of node.anyOf) if (isSchemaObject(branch)) visitChild(branch);
    return deepest + (hasType(node, 'object') ? 1 : 0);
  };
  const nesting = Math.max(...roots.map(depthOf));
  if (nesting > OPENAI_STRICT_MAX_NESTING) {
    throw new OpenAISchemaLimitError(
      `OpenAI strict mode allows at most ${OPENAI_STRICT_MAX_NESTING} levels of nested objects; this schema has ${nesting}. Flatten it, or send it without strict mode.`,
    );
  }
  if (!options.responsesApi) {
    const countEnumValues = (node: JSONSchema7): number => {
      let count = Array.isArray(node.enum) ? node.enum.length : 0;
      forEachSubschema(node, child => (count += countEnumValues(child)));
      return count;
    };
    const enumValues = countEnumValues(schema);
    if (enumValues > OPENAI_STRICT_MAX_ENUM_VALUES) {
      throw new OpenAISchemaLimitError(
        `OpenAI Chat Completions strict mode allows at most ${OPENAI_STRICT_MAX_ENUM_VALUES} enum values in a schema; this schema has ${enumValues}. Use the Responses API, shorten the enums, or send it without strict mode.`,
      );
    }
  }
}
