/**
 * Keeps the key order of tool call arguments in a saved workflow run, for storage adapters whose
 * JSON type reorders object keys. A model's tool call has to be sent back to it as it was written.
 *
 * Serialize with {@link saveToolArgsOrder} as the `JSON.stringify` replacer, and pass what is read
 * back through {@link restoreToolArgsOrder}.
 */

/**
 * The key names of a value in the order they were written: a name, or a name with the order of the
 * object or array it holds. An array has one order per item. Null when there is no order to keep.
 */
type KeyOrder = (string | [string, KeyOrder] | KeyOrder | null)[] | null;

/** Where the order is saved. It sits next to the arguments, so SQL that edits other fields keeps it. */
const ARGS_KEYS = '__argsKeys';

/** What is saved there. `own` holds the value of a field of the same name that the saved data already had. */
type SavedOrder = { keys: KeyOrder; own?: unknown };

/** Data saved without an order can have a field of the same name. Only a value of this exact shape is ours. */
function isSavedOrder(value: unknown): value is SavedOrder {
  return (
    !!value &&
    typeof value === 'object' &&
    'keys' in value &&
    (value.keys === null || Array.isArray(value.keys)) &&
    Object.keys(value).every(key => key === 'keys' || key === 'own')
  );
}

function keyOrder(value: unknown): KeyOrder {
  if (!value || typeof value !== 'object') return null;
  if (Array.isArray(value)) {
    const items = value.map(keyOrder);
    return items.some(Boolean) ? items : null;
  }
  const keys = Object.entries(value).map(([key, child]): string | [string, KeyOrder] => {
    const nested = keyOrder(child);
    return nested ? [key, nested] : key;
  });
  return keys.length > 1 || Array.isArray(keys[0]) ? keys : null;
}

/** Puts the keys `order` names first, in that order, and any others after them. Never drops a value. */
function inKeyOrder(value: unknown, order: unknown): unknown {
  if (!Array.isArray(order) || !value || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map((item, i) => inKeyOrder(item, order[i]));
  const rest = new Map(Object.entries(value));
  const ordered: [string, unknown][] = [];
  for (const entry of order) {
    const [key, nested] = Array.isArray(entry) ? entry : [entry];
    if (!rest.has(key)) continue;
    ordered.push([key, inKeyOrder(rest.get(key), nested)]);
    rest.delete(key);
  }
  return Object.fromEntries([...ordered, ...rest]);
}

/** The field of `node` that holds arguments: a tool call's `args`, or the `value` a state patch sets in them. */
function argsField(node: any): 'args' | 'value' | undefined {
  if (typeof node?.toolCallId === 'string') return 'args';
  if (node?.op === 'set' && Array.isArray(node.path) && node.path.includes('args')) return 'value';
  return undefined;
}

/** A `JSON.stringify` replacer that saves the key order of tool call arguments beside them. */
export function saveToolArgsOrder(_key: string, node: any): unknown {
  const field = argsField(node);
  if (!field) return node;
  const keys = keyOrder(node[field]);
  if (Object.hasOwn(node, ARGS_KEYS)) return { ...node, [ARGS_KEYS]: { keys, own: node[ARGS_KEYS] } };
  return keys ? { ...node, [ARGS_KEYS]: { keys } } : node;
}

/**
 * Applies and removes, in place, the key order {@link saveToolArgsOrder} saved in a parsed value.
 * Everything else stays as it is, including values saved without an order.
 */
export function restoreToolArgsOrder<T>(value: T): T {
  if (!value || typeof value !== 'object') return value;
  const node = value as Record<string, unknown>;
  const field = argsField(node);
  const saved = field && Object.hasOwn(node, ARGS_KEYS) ? node[ARGS_KEYS] : undefined;
  if (field && isSavedOrder(saved)) {
    node[field] = inKeyOrder(node[field], saved.keys);
    if (Object.hasOwn(saved, 'own')) node[ARGS_KEYS] = saved.own;
    else delete node[ARGS_KEYS];
  }
  for (const child of Object.values(node)) restoreToolArgsOrder(child);
  return value;
}
