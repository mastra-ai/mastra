// Internal: plain-JSON checks shared by sequences and property schemas. Not exported from the domain index.

/**
 * Whether `value` survives JSON unchanged, so what's validated, measured, compared and stored is
 * the same value: plain objects and arrays of own, enumerable data properties (no getters, symbol
 * keys, hidden `toJSON` hooks or holes), no cycles, finite numbers, strings, booleans and null.
 */
export function isJsonValue(root: unknown, maxDepth = Infinity): boolean | 'too-deep' {
  // An explicit stack, not recursion: a deeply nested value within the size limits is checked
  // without exhausting the call stack.
  const ancestors = new Set<object>();
  const stack: { value: object; children: unknown[]; next: number }[] = [];
  const enter = (value: unknown): boolean => {
    if (value === null || typeof value === 'string' || typeof value === 'boolean') return true;
    if (typeof value === 'number') return Number.isFinite(value);
    if (typeof value !== 'object' || ancestors.has(value)) return false;
    const array = Array.isArray(value);
    const proto = Object.getPrototypeOf(value);
    if (array ? proto !== Array.prototype : proto !== Object.prototype && proto !== null) return false;
    const keys = Reflect.ownKeys(value).filter(key => !(array && key === 'length'));
    if (array && !keys.every((key, index) => key === String(index))) return false;
    if (array && keys.length !== (value as unknown[]).length) return false;
    const children: unknown[] = [];
    for (const key of keys) {
      const descriptor = Object.getOwnPropertyDescriptor(value, key)!;
      if (typeof key !== 'string' || !descriptor.enumerable || !('value' in descriptor)) return false;
      children.push(descriptor.value);
    }
    ancestors.add(value);
    stack.push({ value, children, next: 0 });
    return true;
  };
  if (!enter(root)) return false;
  while (stack.length > 0) {
    if (stack.length > maxDepth) return 'too-deep';
    const top = stack.at(-1)!;
    if (top.next === top.children.length) {
      ancestors.delete(top.value);
      stack.pop();
    } else if (!enter(top.children[top.next++])) {
      return false;
    }
  }
  return true;
}

/**
 * Properties without the top-level entries that are `undefined`, which JSON would leave out: a
 * validator keeps `{ note: undefined }` for an optional field that wasn't given. Nested ones stay, for
 * {@link isJsonValue} to refuse. Reads no getters; anything but an object comes back as it is.
 */
export function withoutUndefinedProperties<T>(properties: T): T {
  if (!properties || typeof properties !== 'object' || Array.isArray(properties)) return properties;
  const descriptors = Object.getOwnPropertyDescriptors(properties) as Record<string, PropertyDescriptor>;
  const dropped = Object.keys(descriptors).filter(
    key => descriptors[key]!.enumerable && 'value' in descriptors[key]! && descriptors[key]!.value === undefined,
  );
  if (!dropped.length) return properties;
  for (const key of dropped) delete descriptors[key];
  return Object.create(Object.getPrototypeOf(properties), descriptors);
}

const ISO_PARTS = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?(?:Z|[+-](\d{2}):(\d{2}))$/;

/** The shape {@link parseKnowledgeSequenceTime} takes, for a tool's input schema; the calendar check stays in the parser. */
export const KNOWLEDGE_SEQUENCE_TIME_PATTERN = ISO_PARTS.source;

/**
 * Reads an ISO 8601 date-time with a zone into a Date, refusing a calendar-impossible one
 * (`2026-02-30`, `25:00`) that `Date.parse` would roll over into another day.
 */
export function parseKnowledgeSequenceTime(value: string): Date | undefined {
  const parts = ISO_PARTS.exec(value);
  if (!parts) return undefined;
  const [y, mo, d, h, mi, s, oh, om] = parts.slice(1).map(part => Number(part ?? 0));
  // setUTCFullYear keeps the literal year; Date.UTC would read 0000-0099 as 1900-1999.
  const day = new Date(0);
  day.setUTCFullYear(y!, mo! - 1, d!);
  if (day.getUTCFullYear() !== y! || day.getUTCMonth() !== mo! - 1 || day.getUTCDate() !== d!) return undefined;
  if (h! > 23 || mi! > 59 || s! > 59 || oh! > 23 || om! > 59) return undefined;
  const time = Date.parse(value);
  return Number.isNaN(time) ? undefined : new Date(time);
}
