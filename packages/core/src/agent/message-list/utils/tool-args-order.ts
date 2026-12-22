import { getTransformedToolPayload, hasTransformedToolPayload } from '../../../tools/payload-transform';

/**
 * The key order of a tool call's arguments as the model wrote them, kept as a string at
 * `providerMetadata.mastra.toolArgsOrder`. Storage such as Postgres `jsonb` reorders object
 * keys but not strings, so the order survives a reload.
 *
 * Format: `<fingerprint>:<object>;<object>;…`, one entry per object with two or more keys, visited
 * in sorted key order. An entry lists, in written order, each key's index among the object's sorted
 * keys; it is empty when the keys were already sorted. The fingerprint covers every key and the
 * nesting, so arguments whose keys changed since don't match it. No argument name or value is stored.
 *
 * Apps send this string back with their messages, so it is checked in full before it is used.
 */
const TOOL_ARGS_ORDER_KEY = 'toolArgsOrder';

type Metadata = Record<string, unknown> | undefined;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object') return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/**
 * Deep-copy plain objects, writing each one's keys in the order `orderKeys` returns for its sorted
 * keys. Objects are visited in sorted key order, parents first. Arrays keep their order; non-plain
 * values (Dates, Uint8Arrays, class instances) pass through.
 */
function copyWithKeyOrder(value: unknown, orderKeys: (sortedKeys: string[]) => string[]): unknown {
  if (Array.isArray(value)) return value.map(item => copyWithKeyOrder(item, orderKeys));
  if (!isPlainObject(value)) return value;
  const sortedKeys = Object.keys(value).sort();
  const keys = orderKeys(sortedKeys);
  const children = new Map(sortedKeys.map(key => [key, copyWithKeyOrder(value[key], orderKeys)]));
  const copy: Record<string, unknown> = {};
  for (const key of keys) {
    // defineProperty keeps an own `__proto__` key as data instead of setting the prototype.
    Object.defineProperty(copy, key, {
      value: children.get(key),
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
  return copy;
}

/**
 * Sorts keys at every level, so the serialized bytes of a tool payload depend only on its content.
 * An unstable prompt busts provider prompt caches on resumed runs.
 */
export function sortKeysDeep(value: unknown): unknown {
  return copyWithKeyOrder(value, sortedKeys => sortedKeys);
}

/** What saving keeps of `args`, so an order fits the same way before and after a save. */
function toSavedForm(args: unknown): unknown {
  if (!args || typeof args !== 'object') return undefined;
  try {
    return JSON.parse(JSON.stringify(args));
  } catch {
    return undefined;
  }
}

/** Fingerprints every key and the nesting, and lists the keys, as written, of each object that has several. */
function describeKeys(saved: unknown): { fingerprint: string; objects: string[][] } {
  const objects: string[][] = [];
  let hash = 0x811c9dc5; // 32-bit FNV-1a
  const add = (text: string) => {
    for (let i = 0; i < text.length; i++) hash = Math.imul(hash ^ text.charCodeAt(i), 0x01000193);
  };
  const visit = (node: unknown): void => {
    if (Array.isArray(node)) {
      add(`[${node.length}`);
      node.forEach(visit);
    } else if (isPlainObject(node)) {
      const keys = Object.keys(node);
      if (keys.length > 1) objects.push(keys);
      add(`{${keys.length}`);
      for (const key of [...keys].sort()) {
        add(JSON.stringify(key));
        visit(node[key]);
      }
    } else {
      add('.');
    }
  };
  visit(saved);
  return { fingerprint: (hash >>> 0).toString(36), objects };
}

function getSavedOrder(metadata: Metadata): string | undefined {
  const order = (metadata?.mastra as Metadata)?.[TOOL_ARGS_ORDER_KEY];
  return typeof order === 'string' ? order : undefined;
}

/** The saved positions for each object of `saved`, or undefined unless all of them fit. */
function readOrder(saved: unknown, metadata: Metadata): number[][] | undefined {
  const order = getSavedOrder(metadata);
  if (order === undefined || saved === undefined) return undefined;
  const separator = order.indexOf(':');
  const entries = order.slice(separator + 1).split(';');
  const { fingerprint, objects } = describeKeys(saved);
  if (order.slice(0, separator) !== fingerprint || entries.length !== objects.length) return undefined;
  const positions: number[][] = [];
  for (const [i, keys] of objects.entries()) {
    const entry = entries[i] ? entries[i].split(',').map(index => parseInt(index, 36)) : keys.map((_, index) => index);
    const isPermutation =
      entry.length === keys.length &&
      new Set(entry).size === keys.length &&
      entry.every(index => index >= 0 && index < keys.length);
    if (!isPermutation) return undefined;
    positions.push(entry);
  }
  return positions;
}

/** Whether `metadata` holds an order that fits `args`. */
export function hasToolArgsOrder(args: unknown, metadata: Metadata): boolean {
  return getSavedOrder(metadata) !== undefined && readOrder(toSavedForm(args), metadata) !== undefined;
}

/**
 * `args` as a prompt sends them: in the order the model wrote them when that was saved and every key
 * is still the same, otherwise sorted. Keys and values always come from `args`.
 */
export function orderToolArgs(args: unknown, metadata: Metadata): unknown {
  if (getSavedOrder(metadata) === undefined) return sortKeysDeep(args);
  const saved = toSavedForm(args);
  const positions = readOrder(saved, metadata);
  if (!positions) return sortKeysDeep(args);
  let next = 0;
  return copyWithKeyOrder(saved, sortedKeys =>
    sortedKeys.length > 1 ? positions[next++]!.map(index => sortedKeys[index]!) : sortedKeys,
  );
}

/** Removes an order that doesn't fit `args`, which would only describe keys that are no longer there. */
export function dropStaleToolArgsOrder<T extends Metadata>(metadata: T, args: unknown): T {
  if (getSavedOrder(metadata) === undefined || hasToolArgsOrder(args, metadata)) return metadata;
  const { mastra, ...rest } = metadata!;
  const { [TOOL_ARGS_ORDER_KEY]: _stale, ...mastraRest } = mastra as Record<string, unknown>;
  return (Object.keys(mastraRest).length > 0 ? { ...rest, mastra: mastraRest } : rest) as T;
}

/** Adds the key order of a call the model just made to its metadata, unless one that fits is there. */
export function withToolArgsOrder<T extends Metadata>(metadata: T, args: unknown): T {
  if (hasToolArgsOrder(args, metadata)) return metadata;
  const fresh = dropStaleToolArgsOrder(metadata, args);
  const saved = toSavedForm(args);
  const { fingerprint, objects } = describeKeys(saved);
  if (objects.length === 0) return fresh;
  const entries = objects.map(keys => {
    const indexes = new Map([...keys].sort().map((key, index) => [key, index]));
    const written = keys.map(key => indexes.get(key)!);
    return written.every((index, i) => index === i) ? '' : written.map(index => index.toString(36)).join(',');
  });
  const mastra = { ...(fresh?.mastra as Metadata), [TOOL_ARGS_ORDER_KEY]: `${fingerprint}:${entries.join(';')}` };
  return { ...fresh, mastra } as unknown as T;
}

/**
 * Adds the key order to a streamed tool call, so an app that keeps the conversation itself sends it
 * back. Left out when the app is shown other arguments than the ones the model wrote.
 */
export function withStreamedToolArgsOrder<T extends { type: string }>(chunk: T): T {
  if (chunk.type !== 'tool-call') return chunk;
  const { payload, metadata } = chunk as unknown as {
    payload: { args?: unknown; providerMetadata?: Record<string, unknown> };
    metadata?: unknown;
  };
  if (hasTransformedToolPayload(getTransformedToolPayload(metadata, 'display', 'input-available'))) return chunk;
  const providerMetadata = withToolArgsOrder(payload.providerMetadata, payload.args);
  return providerMetadata === payload.providerMetadata
    ? chunk
    : ({ ...chunk, payload: { ...payload, providerMetadata } } as T);
}

/** Keeps the call's saved order when other metadata replaces the call's `mastra` namespace. */
export function preserveToolArgsOrder<T extends Metadata>(callMetadata: Metadata, merged: T): T {
  const order = getSavedOrder(callMetadata);
  if (order === undefined || getSavedOrder(merged) !== undefined) return merged;
  return { ...merged, mastra: { ...(merged?.mastra as Metadata), [TOOL_ARGS_ORDER_KEY]: order } } as unknown as T;
}
