import { describe, expect, it } from 'vitest';

import { restoreToolArgsOrder, saveToolArgsOrder } from './index';

const args = { zip: '75001', options: { units: 'c', days: [{ to: 2, from: 1 }] }, city: 'Paris' };

/** Sorts every object's keys, as a database JSON type may. */
const reorder = (value: any): any =>
  Array.isArray(value)
    ? value.map(reorder)
    : value && typeof value === 'object'
      ? Object.fromEntries(
          Object.keys(value)
            .sort()
            .map(key => [key, reorder(value[key])]),
        )
      : value;
const roundTrip = (value: unknown) =>
  restoreToolArgsOrder(reorder(JSON.parse(JSON.stringify(value, saveToolArgsOrder))));

describe('tool argument key order', () => {
  it('restores the order of arguments at every level and leaves nothing behind', () => {
    const value = { parts: [{ toolCallId: 'a', args }] };
    const loaded: any = roundTrip(value);
    expect(loaded).toStrictEqual(value);
    expect(JSON.stringify(loaded.parts[0].args)).toBe(JSON.stringify(args));
  });

  it('restores the order of a value a state patch sets in the arguments', () => {
    const patch = { op: 'set', path: ['calls', 0, 'args'], value: args };
    const loaded: any = roundTrip([patch]);
    expect(loaded).toStrictEqual([patch]);
    expect(JSON.stringify(loaded[0].value)).toBe(JSON.stringify(args));
  });

  it('saves no order for arguments that have none to keep', () => {
    for (const value of [{ a: 1 }, {}, [1, 2], 'text', null, undefined]) {
      expect(JSON.stringify({ toolCallId: 'a', args: value }, saveToolArgsOrder)).toBe(
        JSON.stringify({ toolCallId: 'a', args: value }),
      );
    }
  });

  it('keeps every current key and value when the saved order no longer fits', () => {
    const now = { extra: { y: 1 }, options: 'none', ['__proto__']: 1, zip: ['75001'] };
    for (const order of [['zip', 'gone', 'options'], 5, 'zip', [1, null, [['zip']], { a: 1 }], { a: 1 }]) {
      const loaded = restoreToolArgsOrder({ toolCallId: 'a', args: structuredClone(now), __argsKeys: order });
      expect(loaded).toStrictEqual({ toolCallId: 'a', args: now });
    }
  });
});
