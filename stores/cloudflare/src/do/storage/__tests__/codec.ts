/** Carries the arguments and results of storage calls between the tests and the Durable Object. */

const TAG = '$codec';

/** The answer the tests computed for a callback argument, given what the callback was called with. */
export interface CallbackAnswer {
  given: unknown;
  value: unknown;
}

const ERROR_FIELDS = [
  'name',
  'message',
  'stack',
  'id',
  'domain',
  'category',
  'details',
  'code',
  'reason',
  'storedResult',
  'storedRequestContext',
  'storedSnapshot',
  'cause',
] as const;

export function encode(value: unknown): unknown {
  if (value === undefined) return { [TAG]: 'undefined' };
  if (typeof value === 'function') return { [TAG]: 'callback' };
  if (typeof value === 'number' && !Number.isFinite(value)) return { [TAG]: 'number', value: String(value) };
  if (typeof value !== 'object' || value === null) return value;
  if (value instanceof Date) return { [TAG]: 'date', value: value.toISOString() };
  if (value instanceof Map) return { [TAG]: 'map', value: encode([...value]) };
  if (value instanceof Error) {
    const fields = ERROR_FIELDS.filter(field => (value as any)[field] !== undefined);
    return { [TAG]: 'error', value: fields.map(field => [field, encode((value as any)[field])]) };
  }
  if (Array.isArray(value)) return Array.from(value, encode);
  if (typeof (value as { toJSON?: unknown }).toJSON === 'function') return encode((value as any).toJSON());
  // As entries, so a key such as `__proto__` stays a key.
  return { [TAG]: 'object', value: Object.entries(value).map(([key, entry]) => [key, encode(entry)]) };
}

export function decode(value: any, callback?: () => unknown): any {
  if (typeof value !== 'object' || value === null) return value;
  if (Array.isArray(value)) return value.map(entry => decode(entry, callback));
  switch (value[TAG]) {
    case 'undefined':
      return undefined;
    case 'callback':
      return callback?.();
    case 'date':
      return new Date(value.value);
    case 'map':
      return new Map(decode(value.value, callback));
    case 'number':
      return Number(value.value);
    case 'error': {
      const isTypeError = value.value.some(
        ([key, entry]: [string, unknown]) => key === 'name' && entry === 'TypeError',
      );
      return assign(isTypeError ? new TypeError() : new Error(), value.value, callback);
    }
    default:
      return assign({}, value.value, callback);
  }
}

function assign<T extends object>(target: T, entries: [string, unknown][], callback?: () => unknown): T {
  for (const [key, entry] of entries) {
    const value = decode(entry, callback);
    Object.defineProperty(target, key, { value, enumerable: true, writable: true, configurable: true });
  }
  return target;
}
