import { describe, expect, it } from 'vitest';
import { compareMessageIds } from './message-ids.js';

describe('compareMessageIds', () => {
  it('orders ids OpenCode created one after another', () => {
    // Real ids from the recorded tool loop, in creation order.
    const ids = ['msg_2625b6877001nIlRC3OzcwYD8D', 'msg_2625b6a060015fKoFOFI8o7O3V', 'msg_2625b6cb800179epDC8LxEPyWd'];

    expect([...ids].reverse().sort(compareMessageIds)).toEqual(ids);
  });

  it('orders rows a fork copied by their sequence number', () => {
    const fork = 'msg_2625b7418001mqKOcCRv7u4ewo';
    const ids = [`${fork}_2`, `${fork}_9`, `${fork}_10`, 'msg_2625b9000001aaaaaaaaaaaaaa'];

    expect([...ids].reverse().sort(compareMessageIds)).toEqual(ids);
  });

  it('compares ids that only end in digits after an underscore as strings', () => {
    // Not fork copies: the prefix is not an OpenCode ascending id.
    expect(compareMessageIds('msg_note_10', 'msg_note_9')).toBeLessThan(0);
    expect(compareMessageIds('msg_01', 'msg_02')).toBeLessThan(0);
  });
});
