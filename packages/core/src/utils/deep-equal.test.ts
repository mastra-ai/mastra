import { describe, expect, it } from 'vitest';
import { deepEqual } from './deep-equal';

describe('deepEqual', () => {
  it('returns true for identical primitives', () => {
    expect(deepEqual(1, 1)).toBe(true);
    expect(deepEqual('hello', 'hello')).toBe(true);
    expect(deepEqual(true, true)).toBe(true);
  });

  it('returns false for different primitives', () => {
    expect(deepEqual(1, 2)).toBe(false);
    expect(deepEqual('a', 'b')).toBe(false);
  });

  it('returns true for the same object reference', () => {
    const obj = { a: 1 };
    expect(deepEqual(obj, obj)).toBe(true);
  });

  it('returns true for deeply equal plain objects', () => {
    expect(deepEqual({ a: 1, b: { c: 2 } }, { a: 1, b: { c: 2 } })).toBe(true);
  });

  it('returns false when object keys differ', () => {
    expect(deepEqual({ a: 1 }, { b: 1 })).toBe(false);
  });

  it('returns false when object values differ', () => {
    expect(deepEqual({ a: 1 }, { a: 2 })).toBe(false);
  });

  it('returns false when objects have different key counts', () => {
    expect(deepEqual({ a: 1, b: 2 }, { a: 1 })).toBe(false);
  });

  it('returns true for equal arrays', () => {
    expect(deepEqual([1, 2, 3], [1, 2, 3])).toBe(true);
  });

  it('returns false for arrays of different length', () => {
    expect(deepEqual([1, 2], [1, 2, 3])).toBe(false);
  });

  it('returns false for arrays with different elements', () => {
    expect(deepEqual([1, 2, 3], [1, 2, 4])).toBe(false);
  });

  it('returns true for equal Date instances', () => {
    const d1 = new Date('2024-01-01');
    const d2 = new Date('2024-01-01');
    expect(deepEqual(d1, d2)).toBe(true);
  });

  it('returns false for different Date instances', () => {
    const d1 = new Date('2024-01-01');
    const d2 = new Date('2025-06-01');
    expect(deepEqual(d1, d2)).toBe(false);
  });

  it('returns true for both null values', () => {
    expect(deepEqual(null, null)).toBe(true);
  });

  it('returns false when only one side is null', () => {
    expect(deepEqual(null, {})).toBe(false);
    expect(deepEqual({}, null)).toBe(false);
  });

  it('returns false for values of different types', () => {
    expect(deepEqual(1, '1')).toBe(false);
  });

  it('returns false when comparing a Date to a plain object', () => {
    // A Date has no own enumerable keys, so without a type guard it would
    // compare equal to an empty object via the generic object branch.
    expect(deepEqual(new Date('2024-01-01'), {})).toBe(false);
    expect(deepEqual({}, new Date('2024-01-01'))).toBe(false);
    expect(deepEqual(new Date('2024-01-01'), { getTime: 1 })).toBe(false);
  });

  it('returns false when comparing an array to a plain object with matching index keys', () => {
    expect(deepEqual([1, 2], { '0': 1, '1': 2 })).toBe(false);
    expect(deepEqual({ '0': 1, '1': 2 }, [1, 2])).toBe(false);
  });

  it('returns false when comparing a Date to an array', () => {
    expect(deepEqual(new Date('2024-01-01'), [])).toBe(false);
    expect(deepEqual([], new Date('2024-01-01'))).toBe(false);
  });

  it('applies the type guards recursively for nested values', () => {
    expect(deepEqual({ when: new Date('2024-01-01') }, { when: {} })).toBe(false);
    expect(deepEqual({ items: [1, 2] }, { items: { '0': 1, '1': 2 } })).toBe(false);
    // Sanity: genuinely equal nested Dates/arrays still match.
    expect(deepEqual({ when: new Date('2024-01-01') }, { when: new Date('2024-01-01') })).toBe(true);
    expect(deepEqual({ items: [1, 2] }, { items: [1, 2] })).toBe(true);
  });
});

describe('deepEqual sparse arrays (#33836)', () => {
  it('does not treat a hole as equal to a value, in either order', () => {
    const sparse = Array(1);
    expect(deepEqual(sparse, [42])).toBe(false);
    expect(deepEqual([42], sparse)).toBe(false);
    expect(deepEqual(Array(1), [undefined])).toBe(false);
    expect(deepEqual(Array(2), Array(2))).toBe(true);
  });
});

describe('deepEqual Map, Set and RegExp (#33463)', () => {
  it('compares Maps by entries regardless of order', () => {
    expect(deepEqual(new Map([['a', 1]]), new Map())).toBe(false);
    expect(deepEqual(new Map([['a', 1]]), new Map([['a', 2]]))).toBe(false);
    expect(deepEqual(new Map([['a', 1]]), new Map([['b', 1]]))).toBe(false);
    expect(
      deepEqual(
        new Map<string, unknown>([
          ['a', 1],
          ['b', { c: [1] }],
        ]),
        new Map<string, unknown>([
          ['b', { c: [1] }],
          ['a', 1],
        ]),
      ),
    ).toBe(true);
  });

  it('compares Sets by members regardless of order', () => {
    expect(deepEqual(new Set([1]), new Set([2]))).toBe(false);
    expect(deepEqual(new Set([1]), new Set([1, 2]))).toBe(false);
    expect(deepEqual(new Set([1, 2]), new Set([2, 1]))).toBe(true);
  });

  it('compares Set members by SameValueZero, like Set.has', () => {
    expect(deepEqual(new Set([NaN]), new Set([NaN]))).toBe(true);
    const shared = { a: 1 };
    expect(deepEqual(new Set([shared]), new Set([shared]))).toBe(true);
    expect(deepEqual(new Set([{ a: 1 }]), new Set([{ a: 1 }]))).toBe(false);
  });

  it('compares cyclic Maps without recursing forever', () => {
    const a = new Map<string, unknown>();
    a.set('self', a);
    const b = new Map<string, unknown>();
    b.set('self', b);
    expect(deepEqual(a, b)).toBe(true);

    const c = new Map<string, unknown>([['n', 1]]);
    c.set('self', c);
    const d = new Map<string, unknown>([['n', 2]]);
    d.set('self', d);
    expect(deepEqual(c, d)).toBe(false);
  });

  it('compares RegExps by source and flags', () => {
    expect(deepEqual(/foo/g, /bar/g)).toBe(false);
    expect(deepEqual(/foo/g, /foo/i)).toBe(false);
    expect(deepEqual(/foo/g, /foo/g)).toBe(true);
  });

  it('never matches a different type, including when nested', () => {
    expect(deepEqual(new Map(), {})).toBe(false);
    expect(deepEqual(new Map(), new Set())).toBe(false);
    expect(deepEqual(/a/, {})).toBe(false);
    expect(deepEqual({ v: new Set([1]) }, { v: new Set([2]) })).toBe(false);
    expect(deepEqual([new Map([['a', 1]])], [new Map([['a', 1]])])).toBe(true);
  });
});
