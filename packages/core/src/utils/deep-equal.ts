/**
 * Deep equality comparison for comparing two values.
 * Handles primitives, arrays, objects, and Date, Map, Set and RegExp instances.
 */
export function deepEqual(a: unknown, b: unknown): boolean {
  return compare(a, b, new WeakMap());
}

// `inProgress` holds the Map pairs already being compared further up the stack, so a Map that
// reaches itself treats the revisited pair as equal instead of recursing forever. Cyclic plain
// objects and arrays still throw, which callers like the workflow engine rely on to mean "not comparable".
function compare(a: unknown, b: unknown, inProgress: WeakMap<object, WeakSet<object>>): boolean {
  // Handle identical references and primitives
  if (a === b) return true;

  // Handle null/undefined
  if (a == null || b == null) return a === b;

  // Handle different types
  if (typeof a !== typeof b) return false;

  // An array is only ever equal to another array, and a Date only to another
  // Date. Without these guards the generic object branch below compares
  // `Object.keys`, so a Date (no own enumerable keys) would equal `{}` and
  // `[1, 2]` would equal `{ '0': 1, '1': 2 }`.
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  if (a instanceof Date !== b instanceof Date) return false;
  if (a instanceof Map !== b instanceof Map) return false;
  if (a instanceof Set !== b instanceof Set) return false;
  if (a instanceof RegExp !== b instanceof RegExp) return false;

  // Handle arrays
  if (Array.isArray(a) && Array.isArray(b)) {
    if (a.length !== b.length) return false;
    // A plain loop, not `every`, so holes are compared too instead of skipped.
    for (let i = 0; i < a.length; i++) {
      if (i in a !== i in b) return false;
      if (!compare(a[i], b[i], inProgress)) return false;
    }
    return true;
  }

  // Handle dates (must check before generic objects since Date is also an object)
  if (a instanceof Date && b instanceof Date) {
    return a.getTime() === b.getTime();
  }

  if (a instanceof RegExp && b instanceof RegExp) {
    return a.source === b.source && a.flags === b.flags;
  }

  if (a instanceof Map && b instanceof Map) {
    if (a.size !== b.size) return false;
    let partners = inProgress.get(a);
    if (partners?.has(b)) return true;
    if (!partners) inProgress.set(a, (partners = new WeakSet()));
    partners.add(b);
    for (const [key, value] of a) {
      if (!b.has(key) || !compare(value, b.get(key), inProgress)) return false;
    }
    return true;
  }

  if (a instanceof Set && b instanceof Set) {
    if (a.size !== b.size) return false;
    // Set membership is by SameValueZero, so NaN matches NaN and objects match only by reference.
    for (const item of a) {
      if (!b.has(item)) return false;
    }
    return true;
  }

  // Handle objects (after Date check to avoid treating Dates as plain objects)
  if (typeof a === 'object' && typeof b === 'object') {
    const aObj = a as Record<string, unknown>;
    const bObj = b as Record<string, unknown>;
    const aKeys = Object.keys(aObj);
    const bKeys = Object.keys(bObj);

    if (aKeys.length !== bKeys.length) return false;

    // Verify that bObj has the same keys as aObj before comparing values
    return aKeys.every(
      key => Object.prototype.hasOwnProperty.call(bObj, key) && compare(aObj[key], bObj[key], inProgress),
    );
  }

  return false;
}
