function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function jsonEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (Array.isArray(a)) {
    return Array.isArray(b) && a.length === b.length && a.every((value, i) => jsonEqual(value, b[i]));
  }
  if (isPlainObject(a) && isPlainObject(b)) {
    const keys = Object.keys(a);
    return (
      keys.length === Object.keys(b).length && keys.every(key => Object.hasOwn(b, key) && jsonEqual(a[key], b[key]))
    );
  }
  return false;
}

function setKey(target: Record<string, unknown>, key: string, value: unknown): void {
  // defineProperty, so a `__proto__` key is stored as data rather than replacing the prototype.
  Object.defineProperty(target, key, { value, writable: true, enumerable: true, configurable: true });
}

/** `state` as JSON, or `undefined` when it can't be (a cycle, a BigInt). */
export function toJsonState(state: unknown): Record<string, unknown> | undefined {
  try {
    return JSON.parse(JSON.stringify(state ?? {}));
  } catch {
    return undefined;
  }
}

/**
 * A copy of `value`'s plain objects and arrays, so changes to the copy don't reach `value`. Other
 * values (Dates, Maps, class instances, functions) are kept as they are, not copied.
 */
export function copyState<T>(value: T, copies = new Map<unknown, unknown>()): T {
  if (!Array.isArray(value) && !isPlainObject(value)) return value;
  if (copies.has(value)) return copies.get(value) as T;
  if (Array.isArray(value)) {
    // Same length, holes left as holes, so the copy indexes like the original.
    const copy: unknown[] = new Array(value.length);
    copies.set(value, copy);
    for (let i = 0; i < value.length; i++) {
      if (i in value) copy[i] = copyState(value[i], copies);
    }
    return copy as T;
  }
  const copy: Record<string, unknown> = Object.getPrototypeOf(value) === null ? Object.create(null) : {};
  copies.set(value, copy);
  for (const key of Object.keys(value)) setKey(copy, key, copyState(value[key], copies));
  return copy as T;
}

/**
 * Whether `value` still equals `copy`, which `copyState` took earlier. Values `copyState` doesn't
 * copy (Dates, Maps, class instances) may have been changed in place, so they never count as equal.
 */
export function equalsStateCopy(copy: unknown, value: unknown, seen = new Set<unknown>()): boolean {
  if (typeof value === 'function') return false;
  if (typeof value !== 'object' || value === null) return copy === value;
  if (seen.has(value)) return false;
  seen.add(value);
  if (Array.isArray(value)) {
    return (
      Array.isArray(copy) &&
      copy.length === value.length &&
      value.every((item, i) => equalsStateCopy(copy[i], item, seen))
    );
  }
  if (!isPlainObject(value) || !isPlainObject(copy)) return false;
  const keys = Object.keys(value);
  return (
    keys.length === Object.keys(copy).length &&
    keys.every(key => Object.hasOwn(copy, key) && equalsStateCopy(copy[key], value[key], seen))
  );
}

/**
 * The top-level keys of `final` that a nested run changed since `base`, the parent state it started
 * from. Compared as JSON, since either side may have been through storage. A key the nested run
 * removed is left out, as in `rebaseNestedState`.
 */
export function changedNestedState(
  base: Record<string, unknown>,
  final: Record<string, unknown>,
): Record<string, unknown> {
  const baseJson = toJsonState(base);
  const finalJson = toJsonState(final);
  const changed: Record<string, unknown> = {};
  for (const key of Object.keys(final)) {
    const unchanged =
      Object.hasOwn(base, key) &&
      (baseJson && finalJson ? jsonEqual(baseJson[key], finalJson[key]) : equalsStateCopy(base[key], final[key]));
    if (!unchanged) setKey(changed, key, final[key]);
  }
  return changed;
}

/**
 * The state a nested run hands back to its parent's step: the nested run's changes since `base`,
 * applied to the parent's current state `target`, so changes the parent's other steps made
 * meanwhile are kept.
 *
 * `base` is the JSON state the nested run's changes are relative to: the state it started from,
 * or the state it resumed from (which its parent already holds). `final` is its state now.
 *
 * Returns every key of `final`. A key the nested run didn't change keeps the parent's value (or
 * takes the nested run's, such as a schema default, when the parent doesn't have it). A list the
 * nested run only appended to gets those items appended to the parent's list, after any the
 * parent's other steps appended. An object is merged key by key. Any other changed value is the
 * nested run's. A top-level key the nested run removed is left alone, as `setState` does.
 */
export function rebaseNestedState<TState>(target: TState, base: Record<string, unknown>, final: TState): TState {
  const finalJson = toJsonState(final);
  if (!finalJson) return final;
  const parent = target as Record<string, unknown>;
  const nested = final as Record<string, unknown>;
  const result: Record<string, unknown> = {};
  for (const key of Object.keys(nested)) {
    setKey(result, key, rebaseValue(parent, key, base[key], nested[key], finalJson[key]));
  }
  return result as TState;
}

/** The rebased value of `key` of the parent object `target`. */
function rebaseValue(
  targetObject: Record<string, unknown>,
  key: string,
  base: unknown,
  final: unknown,
  finalJson: unknown,
): unknown {
  if (!Object.hasOwn(targetObject, key)) return final;
  const target = targetObject[key];
  if (jsonEqual(base, finalJson)) return target;
  if (
    Array.isArray(target) &&
    Array.isArray(base) &&
    Array.isArray(final) &&
    Array.isArray(finalJson) &&
    base.length <= finalJson.length &&
    base.every((value, i) => jsonEqual(value, finalJson[i]))
  ) {
    return [...target, ...final.slice(base.length)];
  }
  if (isPlainObject(target) && isPlainObject(base) && isPlainObject(final) && isPlainObject(finalJson)) {
    const result: Record<string, unknown> = {};
    for (const key of Object.keys(target)) {
      if (!Object.hasOwn(base, key) || Object.hasOwn(final, key)) setKey(result, key, target[key]);
    }
    for (const key of Object.keys(final)) {
      setKey(result, key, rebaseValue(target, key, base[key], final[key], finalJson[key]));
    }
    return result;
  }
  return final;
}

/**
 * Removes the state a nested run started from out of a step result that is leaving the process.
 *
 * A storage v1 parent that parks on a nested run records that state in `suspendPayload.__workflow_meta.startState`
 * so a crashed parent can rebase the run's changes when it re-drives the step. Callers never need it:
 * results keep the rest of the metadata (run id, path, `.foreach()` iteration ids) but not workflow
 * state, which they only see through `includeState`.
 */
export function withoutNestedRunStartState<T>(stepResult: T): T {
  if (Array.isArray(stepResult)) {
    const items = stepResult.map(item => stripStartStateOnce(item));
    return items as T;
  }
  return stripStartStateOnce(stepResult) as T;
}

function stripStartStateOnce(value: unknown): unknown {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return value;

  const result = value as Record<string, unknown>;
  const suspendPayload = result.suspendPayload as Record<string, unknown> | undefined;
  const meta = suspendPayload?.__workflow_meta as Record<string, unknown> | undefined;
  if (!meta || typeof meta !== 'object' || Array.isArray(meta)) return value;

  // A `.foreach()` over a nested run keeps one base per parked item, next to the item's own metadata.
  // An item that parks is stripped here even when the step's own metadata carries no base: a sibling
  // item that fails leaves the step metadata without one while the parked item keeps its own.
  const { startState: _startState, foreachOutput, ...restMeta } = meta;
  const isList = Array.isArray(foreachOutput);
  const nextForeachOutput = isList ? (foreachOutput as unknown[]).map(stripStartStateOnce) : foreachOutput;
  const listChanged = isList && (nextForeachOutput as unknown[]).some((item, index) => item !== foreachOutput[index]);
  const hasBase = Object.hasOwn(meta, 'startState');

  if (!hasBase && !listChanged) return value;

  // The list itself is part of the step result; only the bases inside it are internal.
  const nextMeta: Record<string, unknown> = { ...restMeta };
  if (Object.hasOwn(meta, 'foreachOutput')) {
    nextMeta.foreachOutput = isList ? nextForeachOutput : foreachOutput;
  }

  return { ...result, suspendPayload: { ...suspendPayload, __workflow_meta: nextMeta } };
}
