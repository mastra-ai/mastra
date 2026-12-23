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

  it('keeps a field of the same name that is not its own', () => {
    for (const own of [['x'], 'user', 5, null, { keys: ['zip'] }, { keys: null, own: 1 }, { toolCallId: 'n', args }]) {
      const values = [
        // Any object, such as a step's output.
        { id: 1, __argsKeys: own },
        // An argument of a tool call, and a field of the call itself, with and without an order to save.
        { toolCallId: 'a', args: { zip: 1, __argsKeys: own, city: 2 } },
        { toolCallId: 'a', args, __argsKeys: own },
        { toolCallId: 'a', args: {}, __argsKeys: own },
        { op: 'set', path: ['args'], value: args, __argsKeys: own },
      ];
      const loaded: any = roundTrip(values);
      expect(loaded).toStrictEqual(values);
      expect(JSON.stringify(loaded[1].args)).toBe(JSON.stringify(values[1]!.args));
      expect(JSON.stringify(loaded[2].args)).toBe(JSON.stringify(args));
      // Saving and loading it again changes nothing either.
      expect(roundTrip(loaded)).toStrictEqual(values);
    }
  });

  it('keeps a field of the same name in rows saved without an order', () => {
    for (const own of [
      ['x'],
      [['zip']],
      'user',
      5,
      null,
      {},
      { other: 1 },
      { keys: 'zip' },
      { keys: ['zip'], other: 1 },
    ]) {
      const row = [{ __argsKeys: own }, { toolCallId: 'a', args, __argsKeys: own }];
      expect(restoreToolArgsOrder(structuredClone(row))).toStrictEqual(row);
    }
  });

  it('keeps every current key and value when the saved order no longer fits', () => {
    const now = { extra: { y: 1 }, options: 'none', ['__proto__']: 1, zip: ['75001'] };
    for (const keys of [['zip', 'gone', 'options'], [], null, [1, null, [['zip']], { a: 1 }]]) {
      const loaded = restoreToolArgsOrder({ toolCallId: 'a', args: structuredClone(now), __argsKeys: { keys } });
      expect(loaded).toStrictEqual({ toolCallId: 'a', args: now });
    }
  });
});
