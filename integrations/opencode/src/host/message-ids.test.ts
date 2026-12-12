import { expect, it } from 'vitest';
import { compareMessageIds } from './message-ids.js';

const fork = 'msg_2625b7418001mqKOcCRv7u4ewo';

it.each([
  ['ids created one after another', ['msg_2625b6877001nIlRC3OzcwYD8D', 'msg_2625b6a060015fKoFOFI8o7O3V']],
  ['fork copies by sequence number', [`${fork}_2`, `${fork}_9`, `${fork}_10`, 'msg_2625b9000001aaaaaaaaaaaaaa']],
  // Not fork copies: the prefix is not an OpenCode ascending id, so they compare as strings.
  ['ids ending in digits after an underscore', ['msg_01', 'msg_note_10', 'msg_note_9']],
])('orders %s', (_name, ids) => {
  expect([...ids].reverse().sort(compareMessageIds)).toEqual(ids);
});
