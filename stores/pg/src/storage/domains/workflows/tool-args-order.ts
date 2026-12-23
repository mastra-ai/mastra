import { toPgJson } from '../../db/sanitize-json';

/**
 * The key names of a value in the order they were written: a name, or a name with the order of the
 * object or array it holds. An array has one order per item. Null when there is no order to keep.
 */
type KeyOrder = (string | [string, KeyOrder] | KeyOrder | null)[] | null;

/** Where a saved tool call keeps the order of its `args`. Only this adapter sees it. */
const ARGS_KEYS = '__argsKeys';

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

/**
 * `toPgJson` for a saved run. `jsonb` doesn't keep the order of object keys, and a model's tool call
 * has to be replayed to it as it was written, so each tool call is saved with the order of its
 * arguments' keys. It sits next to `args`, so SQL that moves or edits other fields keeps it.
 */
export function toRunJson(value: unknown): string {
  return toPgJson(value, (_key, node) => {
    if (typeof node?.toolCallId !== 'string') return node;
    const order = keyOrder(node.args);
    return order ? { ...node, [ARGS_KEYS]: order } : node;
  });
}

/** Undoes {@link toRunJson} on a parsed value, in place. Values saved without an order stay as they are. */
export function fromRunJson<T>(value: T): T {
  if (!value || typeof value !== 'object') return value;
  const node = value as Record<string, unknown>;
  if (Object.hasOwn(node, ARGS_KEYS)) {
    node.args = inKeyOrder(node.args, node[ARGS_KEYS]);
    delete node[ARGS_KEYS];
  }
  for (const child of Object.values(node)) fromRunJson(child);
  return value;
}
