import type { JSONSchema7 } from 'json-schema';

/**
 * Gemini tool schema rules. Mastra sends a tool schema to Gemini as written and changes only what a live run
 * showed fails. Each rule names the failure it prevents. Two senders were checked: the AI SDK Google provider v6
 * (Mastra's model router), which converts the schema to Gemini's OpenAPI `parameters` first, and v7, which sends
 * `parametersJsonSchema` unchanged. Every rule produces JSON Schema both accept, since the layer cannot tell them apart.
 */

type Node = Record<string, unknown>;

const isNode = (value: unknown): value is Node => !!value && typeof value === 'object' && !Array.isArray(value);

/** Mastra's own markers, used to read the model's arguments. They are not part of the user's schema. */
const MASTRA_MARKERS = ['x-date'] as const;

/** Name of the root-level definition a root self-reference is pointed at. */
export const ROOT_DEFINITION = '__root';

const TYPE_KEYWORDS: Record<string, readonly string[]> = {
  string: ['minLength', 'maxLength', 'pattern', 'format', 'contentEncoding', 'contentMediaType'],
  number: ['minimum', 'maximum', 'exclusiveMinimum', 'exclusiveMaximum', 'multipleOf'],
  integer: ['minimum', 'maximum', 'exclusiveMinimum', 'exclusiveMaximum', 'multipleOf'],
  array: [
    'items',
    'prefixItems',
    'additionalItems',
    'minItems',
    'maxItems',
    'uniqueItems',
    'contains',
    'minContains',
    'maxContains',
  ],
  object: [
    'properties',
    'required',
    'additionalProperties',
    'patternProperties',
    'propertyNames',
    'minProperties',
    'maxProperties',
  ],
};

/** Calls `visit` on every direct subschema of `node`. */
function forEachSubschema(node: Node, visit: (child: Node) => void): void {
  for (const key of ['properties', 'patternProperties', 'definitions', '$defs'] as const) {
    if (isNode(node[key])) Object.values(node[key]).forEach(child => isNode(child) && visit(child));
  }
  for (const key of [
    'items',
    'additionalItems',
    'additionalProperties',
    'contains',
    'propertyNames',
    'not',
    'if',
    'then',
    'else',
  ] as const) {
    if (isNode(node[key])) visit(node[key]);
  }
  for (const key of ['anyOf', 'oneOf', 'allOf', 'prefixItems', 'items'] as const) {
    if (Array.isArray(node[key])) (node[key] as unknown[]).forEach(child => isNode(child) && visit(child));
  }
}

function appendNote(node: Node, note: string): void {
  const description = node['description'];
  node['description'] = typeof description === 'string' && description !== '' ? `${description} ${note}` : note;
}

const formatValue = (value: unknown) => JSON.stringify(value);

/**
 * How many characters one conversion may repeat: subschemas quoted in descriptions, and nested schemas copied
 * for references. Without it, a schema is repeated once for each level around it. Ordinary tools stay far below it.
 */
const REPEATED_TEXT_LIMIT = 64 * 1024;

/** The approximate JSON length of `value`. `lengths` holds each object's, so nested ones are measured once. */
function textLength(value: unknown, lengths: Map<object, number>): number {
  if (value === null || typeof value !== 'object') return String(value).length + 2;
  let length = lengths.get(value);
  if (length === undefined) {
    length = 2;
    for (const [key, child] of Object.entries(value)) length += key.length + 4 + textLength(child, lengths);
    lengths.set(value, length);
  }
  return length;
}

const OMITTED = 'a schema omitted here because it is too large';

/** Writes a subschema into a description. */
type Quote = (schema: unknown) => string;

/** Quotes subschemas until {@link REPEATED_TEXT_LIMIT} is used up, then says that the schema was left out. */
function createQuote(root: Node): Quote {
  const lengths = new Map<object, number>();
  textLength(root, lengths);
  let remaining = REPEATED_TEXT_LIMIT;
  return schema => {
    if (textLength(schema, lengths) <= remaining) {
      const text = JSON.stringify(schema);
      if (text.length <= remaining) {
        remaining -= text.length;
        return text;
      }
    }
    return OMITTED;
  };
}

function referenceTarget(root: Node, ref: string): Node | undefined {
  if (ref === '#') return root;
  if (!ref.startsWith('#/')) return;
  let pointer: string;
  try {
    pointer = decodeURIComponent(ref.slice(2));
    if (/~(?![01])/.test(pointer)) return;
  } catch {
    return;
  }
  let target: unknown = root;
  for (const token of pointer.split('/')) {
    const key = token.replace(/~1/g, '/').replace(/~0/g, '~');
    if ((!isNode(target) && !Array.isArray(target)) || !Object.hasOwn(target, key)) return;
    target = (target as Node)[key];
  }
  return isNode(target) ? target : undefined;
}

/** Follow local references when reading the model's arguments. */
export function derefLocal(schema: Node, root: Node): Node {
  let node = schema;
  for (let hops = 0; typeof node['$ref'] === 'string' && hops < 32; hops++) {
    const target = referenceTarget(root, node['$ref']);
    if (!target) break;
    node = target;
  }
  return node;
}

/** The v6 converter follows only direct children of root-level definitions. Rewrite pointers
 * before copying their targets so recursive edges refer to the same definition. */
function pointRefsAtDefinitions(schema: Node): void {
  const group = schema['$defs'] ? '$defs' : 'definitions';
  const definitions = (schema[group] as Node) ?? {};
  const names = new Map<Node, string>();
  const subschemas = new Set<Node>();
  let next = 0;
  function collect(node: Node) {
    subschemas.add(node);
    const ref = node['$ref'];
    if (typeof ref === 'string') {
      const target = referenceTarget(schema, ref);
      if (!target) {
        delete node['$ref'];
        node['type'] ??= 'object';
      } else if (!/^#\/(?:\$defs|definitions)\/[^/]+$/.test(ref) || /%2f/i.test(ref)) {
        let name = names.get(target);
        if (!name) {
          name = target === schema ? ROOT_DEFINITION : `__ref${next++}`;
          while (Object.hasOwn(definitions, name)) name = `${target === schema ? ROOT_DEFINITION : '__ref'}${next++}`;
          names.set(target, name);
        }
        node['$ref'] = `#/${group}/${name}`;
      }
    }
    forEachSubschema(node, collect);
  }
  collect(schema);
  const lengths = new Map<object, number>();
  let copied = 0;
  for (const target of names.keys()) copied += textLength(target, lengths);
  // Targets nested in each other would each copy the levels below. Past the limit, a copy refers to nested
  // subschemas instead. A target outside the places a schema can be (`#/properties`) is copied while it fits.
  const copy = (value: unknown, top = true): unknown => {
    if (copied <= REPEATED_TEXT_LIMIT) return structuredClone(value);
    if (Array.isArray(value)) return value.map(item => copy(item, false));
    if (!isNode(value)) return value;
    const name = top || !subschemas.has(value) ? undefined : names.get(value);
    if (name) return { $ref: `#/${group}/${name}` };
    return Object.fromEntries(Object.entries(value).map(([key, child]) => [key, copy(child, false)]));
  };
  let remaining = REPEATED_TEXT_LIMIT;
  const fits = (target: Node) => {
    if (copied <= REPEATED_TEXT_LIMIT || subschemas.has(target)) return true;
    const length = textLength(target, lengths);
    if (length > remaining) return false;
    remaining -= length;
    return true;
  };
  const additions: Node = {};
  for (const [target, name] of names) {
    if (target === schema) {
      const { $schema: _, definitions: _definitions, $defs: _defs, ...root } = schema;
      additions[name] = copy(root);
    } else {
      additions[name] = fits(target) ? copy(target) : { type: 'object', description: `Must match ${OMITTED}.` };
    }
  }
  if (names.size) schema[group] = { ...definitions, ...additions };
}

/**
 * Gemini needs the root to be an object. A root `anyOf`/`oneOf` (a discriminated union) gets
 * `Request contains an invalid argument` on both senders; a root with properties but no `type` gets
 * `properties: only allowed for OBJECT type` on v6. A union of object branches becomes one object: properties
 * are combined (a property defined differently across branches becomes an `anyOf` of its definitions), and only
 * the properties every branch requires stay required.
 */
function rootToObject(schema: Node): void {
  const branches = (schema['anyOf'] ?? schema['oneOf']) as unknown[] | undefined;
  if (schema['type'] === undefined && Array.isArray(branches) && branches.length > 0 && branches.every(isNode)) {
    const objects = branches as Node[];
    if (objects.every(branch => branch['type'] === 'object' || isNode(branch['properties']))) {
      // Each property's distinct definitions, by their JSON.
      const properties: Record<string, Map<string, unknown>> = Object.create(null);
      for (const branch of objects) {
        for (const [key, value] of Object.entries((branch['properties'] as Node) ?? {})) {
          const defs = (properties[key] ??= new Map());
          const json = JSON.stringify(value);
          if (!defs.has(json)) defs.set(json, value);
        }
      }
      const required = objects
        .map(branch => (Array.isArray(branch['required']) ? (branch['required'] as string[]) : []))
        .reduce((common, list) => {
          const names = new Set(list);
          return common.filter(key => names.has(key));
        });
      delete schema['anyOf'];
      delete schema['oneOf'];
      schema['type'] = 'object';
      schema['properties'] = Object.fromEntries(
        Object.entries(properties).map(([key, defs]) => {
          const distinct = [...defs.values()];
          return [key, distinct.length === 1 ? distinct[0] : { anyOf: distinct }];
        }),
      );
      schema['required'] = required;
    }
  }
  if (schema['type'] === undefined && isNode(schema['properties'])) schema['type'] = 'object';
}

/**
 * zod wraps a `$ref` that carries a description as `allOf: [{ $ref }]`. Gemini then sends the object as a plain
 * string (every run, on both senders); `{ $ref, description }` is filled correctly. A single-entry `allOf` is merged
 * into its node. An `allOf` with several entries (a zod intersection) is filled correctly as written and is kept.
 */
function mergeSingleAllOf(node: Node): void {
  const allOf = node['allOf'];
  if (!Array.isArray(allOf) || allOf.length !== 1 || !isNode(allOf[0])) return;
  const { allOf: _, ...own } = node;
  // Combining validation keywords can change their scope (notably additionalProperties).
  if (
    Object.keys(own).some(
      key => !['title', 'description', 'default', 'examples', '$schema', '$defs', 'definitions'].includes(key),
    )
  )
    return;
  for (const key of Object.keys(node)) delete node[key];
  Object.assign(node, allOf[0], own);
}

/** v6 converts `oneOf` loosely: Gemini sends a discriminated union as a JSON string. `anyOf` is filled correctly. */
function oneOfToAnyOf(node: Node): void {
  if (!Array.isArray(node['oneOf'])) return;
  node['anyOf'] = node['oneOf'];
  delete node['oneOf'];
}

/**
 * A type array with several non-null types keeps its type-specific keywords on the node. v6 rejects that
 * (`field predicate failed: $type == Type.ARRAY`, `properties: only allowed for OBJECT type`), so each type
 * becomes an `anyOf` branch carrying its own keywords. A type array without type-specific keywords is kept.
 */
function splitMultiType(node: Node): void {
  const types = node['type'];
  if (!Array.isArray(types)) return;
  const nonNull = types.filter(type => type !== 'null');
  if (nonNull.length < 2) return;
  const specific = new Set(nonNull.flatMap(type => TYPE_KEYWORDS[type as string] ?? []));
  if (![...specific].some(key => key in node)) return;

  const branches = nonNull.map(type => {
    const branch: Node = { type };
    for (const key of TYPE_KEYWORDS[type as string] ?? []) if (key in node) branch[key] = node[key];
    return branch;
  });
  if (types.includes('null')) branches.push({ type: 'null' });
  delete node['type'];
  for (const key of specific) delete node[key];
  node['anyOf'] = branches;
}

/**
 * Gemini rejects an `items` list (`Unknown name "items"… cannot start list` on v6, `items must be a boolean or an
 * object` on v7), and v6 rejects an array without `items`, or with `items: false` (`items: missing field`). A tuple's entries become one
 * `items` schema (`anyOf` of the entries; `prefixItems` is kept), and an array with no item schema gets one.
 */
function fixItems(node: Node): void {
  const isArray = node['type'] === 'array' || (Array.isArray(node['type']) && node['type'].includes('array'));
  if (Array.isArray(node['items'])) {
    const entries = node['items'] as unknown[];
    node['items'] = entries.length === 1 ? entries[0] : { anyOf: entries };
    if (node['additionalItems'] === false) delete node['additionalItems'];
  } else if (isArray && (node['items'] === undefined || node['items'] === false)) {
    node['items'] = Array.isArray(node['prefixItems']) ? { anyOf: node['prefixItems'] } : {};
  }
}

const isNonEmptyString = (value: unknown): value is string => typeof value === 'string' && value !== '';

function inferType(values: unknown[]): string | string[] | undefined {
  const types = new Set<string>();
  const numberType = values.every(value => typeof value !== 'number' || Number.isInteger(value)) ? 'integer' : 'number';
  for (const value of values) {
    if (typeof value === 'string' || typeof value === 'boolean') types.add(typeof value);
    else if (typeof value === 'number') types.add(numberType);
    else return undefined;
  }
  return types.size === 1 ? [...types][0] : types.size > 1 ? [...types] : undefined;
}

/**
 * Gemini only takes an `enum` of non-empty strings: v6 throws `Google does not support this JSON Schema enum` for any
 * other value (and converts `const` to an `enum` first), and v7 rejects mixed-type enums. Gemini also ignores `const`
 * on v7 (every run sent another value), while `enum: [value]` is followed.
 *
 * - A non-empty string `const` gets a matching `enum`; the `const` is kept.
 * - A string enum stays. A `null` among its values becomes a `{ type: 'null' }` branch.
 * - Any other enum or const is removed, the node keeps (or gets) a type, and the allowed values go into the
 *   description, which Gemini follows.
 */
function fixEnum(node: Node): void {
  if ('const' in node) {
    if (isNonEmptyString(node['const'])) {
      if (!Array.isArray(node['enum'])) node['enum'] = [node['const']];
    } else {
      node['enum'] = [node['const']];
      delete node['const'];
    }
  }
  const values = node['enum'];
  if (!Array.isArray(values) || values.length === 0) return;

  const nonNull = values.filter(value => value !== null);
  const typed =
    node['type'] === undefined ||
    node['type'] === 'string' ||
    (Array.isArray(node['type']) && node['type'].every(t => t === 'string' || t === 'null'));
  if (typed && nonNull.length > 0 && nonNull.every(isNonEmptyString) && node['anyOf'] === undefined) {
    const allowsNull = values.includes(null) || (Array.isArray(node['type']) && node['type'].includes('null'));
    node['enum'] = nonNull;
    if (!allowsNull) {
      node['type'] = 'string';
      return;
    }
    const { description, title, ...rest } = node;
    for (const key of Object.keys(node)) delete node[key];
    Object.assign(node, {
      ...(title !== undefined ? { title } : {}),
      ...(description !== undefined ? { description } : {}),
      anyOf: [{ ...rest, type: 'string' }, { type: 'null' }],
    });
    return;
  }

  delete node['enum'];
  if (node['type'] === 'null') return;
  if (node['type'] === undefined && node['anyOf'] === undefined) {
    const type = inferType(nonNull);
    if (type !== undefined) node['type'] = type;
  }
  if (values.includes(null)) {
    if (typeof node['type'] === 'string') node['type'] = [node['type'], 'null'];
    else if (Array.isArray(node['type']) && !node['type'].includes('null')) node['type'] = [...node['type'], 'null'];
  }
  const formatted = values.map(formatValue);
  appendNote(node, formatted.length === 1 ? `Must be ${formatted[0]}.` : `Must be one of: ${formatted.join(', ')}.`);
}

/** The one non-null branch of a nullable `anyOf`, which the v6 conversion collapses the node into. */
function collapsedBranch(node: Node): Node | undefined {
  const anyOf = node['anyOf'];
  if (!Array.isArray(anyOf) || !anyOf.some(branch => isNode(branch) && branch['type'] === 'null')) return undefined;
  const nonNull = anyOf.filter(branch => !(isNode(branch) && branch['type'] === 'null'));
  return nonNull.length === 1 && isNode(nonNull[0]) ? nonNull[0] : undefined;
}

/**
 * The v6 conversion collapses a nullable `anyOf` with one non-null branch into that branch, and the branch's
 * description replaces the node's (`Object.assign(result, converted)` in `@ai-sdk/google`). The node's description
 * is moved into the branch that survives, ahead of the branch's own.
 */
function keepNullableDescription(node: Node): void {
  const description = node['description'];
  if (typeof description !== 'string' || description === '') return;
  let target = collapsedBranch(node);
  if (!target) return;
  for (let next = collapsedBranch(target); next; next = collapsedBranch(target)) {
    if (typeof target['description'] === 'string') break;
    target = next;
  }
  const own = target['description'];
  if (typeof own === 'string' && own !== '') {
    target['description'] = own.startsWith(description) ? own : `${description} ${own}`;
  } else {
    target['description'] = description;
  }
  delete node['description'];
}

/** Formats Gemini ignored on both senders, with the description that made it follow them. */
const IGNORED_FORMAT_NOTES: Record<string, string> = {
  duration: 'An ISO 8601 duration, for example P3DT4H.',
  'relative-json-pointer': 'A relative JSON Pointer, for example 0/foo or 1#.',
};

/** Subschemas a note quotes, as the user wrote them. `additionalProperties` is already put into words. */
type WrittenSubschemas = Partial<Record<'contains' | 'additionalProperties' | 'if' | 'then' | 'else', string>>;

/** "a string" for a schema that only names a type, otherwise the schema itself. */
function describeValue(schema: unknown, quote: Quote): string {
  if (isNode(schema) && typeof schema['type'] === 'string' && Object.keys(schema).length === 1) {
    return /^[aeiou]/.test(schema['type']) ? `an ${schema['type']}` : `a ${schema['type']}`;
  }
  return `valid against ${quote(schema)}`;
}

/**
 * Constraints the v6 conversion drops before sending, or that Gemini ignores on both senders, are described in
 * words as well. The keyword stays in the schema. Gemini follows the description: for example `gt`/`lt` plus
 * `multipleOf` went from 2 to 18 valid calls out of 18, and a `pattern` on v6 from 0 to 9 out of 9. In paired runs
 * with and without the note, closed empty objects, `patternProperties`, `if`/`then`/`else` and the `duration` and
 * `relative-json-pointer` formats went from at most 8 valid out of 50 to all valid; record values from 3 to 10 out of
 * 10, and `propertyNames` from 6 to 14 out of 15.
 */
function describeLostConstraints(node: Node, written: WrittenSubschemas, quote: Quote): void {
  const notes: string[] = [];
  const formatNote = typeof node['format'] === 'string' ? IGNORED_FORMAT_NOTES[node['format']] : undefined;
  if (formatNote) notes.push(formatNote);
  // zod emits a pattern for every string format it knows; the format already says it, so no note.
  if (typeof node['pattern'] === 'string' && typeof node['format'] !== 'string') {
    notes.push(`Must match the regular expression ${node['pattern']}.`);
  }
  if (typeof node['maxLength'] === 'number') notes.push(`At most ${node['maxLength']} characters.`);
  // zod gives every `.int()` the safe-integer range; that is not a constraint worth describing.
  const bound = (value: unknown): value is number =>
    typeof value === 'number' && Math.abs(value) !== Number.MAX_SAFE_INTEGER;
  if (bound(node['minimum'])) notes.push(`At least ${node['minimum']}.`);
  if (typeof node['exclusiveMinimum'] === 'number') notes.push(`Greater than ${node['exclusiveMinimum']}.`);
  if (bound(node['maximum'])) notes.push(`At most ${node['maximum']}.`);
  if (typeof node['exclusiveMaximum'] === 'number') notes.push(`Less than ${node['exclusiveMaximum']}.`);
  if (typeof node['multipleOf'] === 'number') notes.push(`Must be a multiple of ${node['multipleOf']}.`);
  const min = node['minItems'];
  const max = node['maxItems'];
  if (typeof min === 'number' && min === max) notes.push(`Exactly ${min} items.`);
  else {
    if (typeof min === 'number' && min > 0) notes.push(`At least ${min} items.`);
    if (typeof max === 'number') notes.push(`At most ${max} items.`);
  }
  if (node['uniqueItems'] === true) notes.push('Items must be unique.');
  if (written.contains !== undefined) {
    const count = typeof node['minContains'] === 'number' ? node['minContains'] : 1;
    notes.push(`At least ${count} item${count === 1 ? '' : 's'} must match ${written.contains}.`);
  }
  const properties = isNode(node['properties']) ? Object.keys(node['properties']) : [];
  const patterns = isNode(node['patternProperties']) ? Object.entries(node['patternProperties']) : [];
  if (node['additionalProperties'] === false && properties.length === 0 && patterns.length === 0) {
    notes.push('Must be an empty object: {}. Do not add any properties.');
  }
  for (const [pattern, value] of patterns) {
    if (patterns.length === 1 && properties.length === 0 && node['additionalProperties'] === false) {
      notes.push(`Every property name must match ${pattern}, and its value must be ${describeValue(value, quote)}.`);
    } else {
      notes.push(`For names matching ${pattern}, values must be ${describeValue(value, quote)}.`);
    }
  }
  if (patterns.length > 0 && node['additionalProperties'] === false) notes.push('No other properties.');
  if (isNode(node['propertyNames']) && typeof node['propertyNames']['pattern'] === 'string') {
    notes.push(`Every property name must match ${node['propertyNames']['pattern']}.`);
  }
  if (written.additionalProperties !== undefined) {
    const value = written.additionalProperties;
    notes.push(
      properties.length || patterns.length
        ? `For names outside the declared properties and patterns, values must be ${value}.`
        : `Every value in this object must be ${value}.`,
    );
  }
  if (written.if !== undefined) {
    const then = written.then === undefined ? ' nothing more is required' : ` it must also match ${written.then}`;
    const otherwise = written.else === undefined ? '' : `; otherwise it must match ${written.else}`;
    notes.push(`If the value matches ${written.if},${then}${otherwise}.`);
  }
  if (notes.length > 0) appendNote(node, notes.join(' '));
}

/** Applies every rule to `node` and its subschemas, children first. */
function applyRules(node: Node, quote: Quote): void {
  mergeSingleAllOf(node);
  splitMultiType(node);
  // Described as the user wrote them, before their own subschema rules run.
  const written: WrittenSubschemas = {};
  for (const key of ['contains', 'additionalProperties', 'if', 'then', 'else'] as const) {
    if (isNode(node[key])) {
      written[key] = key === 'additionalProperties' ? describeValue(node[key], quote) : quote(node[key]);
    }
  }
  forEachSubschema(node, child => applyRules(child, quote));
  oneOfToAnyOf(node);
  fixItems(node);
  fixEnum(node);
  describeLostConstraints(node, written, quote);
  keepNullableDescription(node);
}

/**
 * Returns the schema to send to Gemini: `schema` with only the changes Gemini needs. It keeps Mastra's markers;
 * remove them with {@link toGeminiWireSchema} before sending.
 */
export function toGeminiJSONSchema(schema: JSONSchema7): JSONSchema7 {
  const result = structuredClone(schema) as Node;
  pointRefsAtDefinitions(result);
  rootToObject(result);
  applyRules(result, createQuote(result));
  return result as JSONSchema7;
}

/** Google provider 1.x ignores references. Expand references on the wire until a path repeats. */
export function inlineLegacyReferences(schema: JSONSchema7): JSONSchema7 {
  const root = schema as Node;
  const result = { ...root };
  delete result.definitions;
  delete result.$defs;
  // Shared definitions can double the expanded tree at every level. Charge each copy,
  // not just each distinct definition, and keep long chains off the call stack.
  const sizes = new Map<Node, number>();
  let remaining = 256 * 1024;
  const open = new Set<Node>();
  const expand = (node: Node) => {
    if (typeof node.$ref !== 'string') return forEachSubschema(node, expand);
    const target = derefLocal(node, root);
    delete node.$ref;
    const size = sizes.get(target) ?? new TextEncoder().encode(JSON.stringify(target)).length;
    sizes.set(target, size);
    if (target === node || target.$ref || open.has(target) || open.size >= 128 || size > remaining) {
      node.type = 'object';
      return;
    }
    remaining -= size;
    open.add(target);
    Object.assign(node, structuredClone(target), { ...node });
    forEachSubschema(node, expand);
    open.delete(target);
  };
  expand(result);
  return result as JSONSchema7;
}

/** Returns a copy of `schema` without Mastra's validation markers, ready to send. */
export function toGeminiWireSchema(schema: JSONSchema7, specificationVersion?: string): JSONSchema7 {
  const copy = structuredClone(schema) as Node;
  const strip = (node: Node) => {
    for (const marker of MASTRA_MARKERS) delete node[marker];
    forEachSubschema(node, strip);
    // Core's AI SDK 5+ tool preparation assigns typeless properties a union that excludes arrays.
    // Make unrestricted fields explicit before that step, without changing the schema used for validation.
    if (specificationVersion && specificationVersion !== 'v1' && isNode(node.properties)) {
      for (const field of Object.values(node.properties)) {
        if (
          isNode(field) &&
          Object.keys(field).every(key => ['description', 'title', 'default', 'examples'].includes(key))
        ) {
          field.anyOf = [
            ...['string', 'number', 'boolean', 'object', 'null'].map(type => ({ type })),
            { type: 'array', items: {} },
          ];
        }
      }
    }
  };
  strip(copy);
  return copy as JSONSchema7;
}
