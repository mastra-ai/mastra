import { decodeKittyPrintable, matchesKey } from '@earendil-works/pi-tui';
import type { KeyId } from '@earendil-works/pi-tui';

export const isKey = (data: string, key: KeyId) => matchesKey(data, key);

const pasteStart = '\x1b[200~';
const pasteEnd = '\x1b[201~';

/** Typed or pasted text, or undefined for control keys and chords. */
export function textOf(data: string): string | undefined {
  if (data.startsWith(pasteStart)) return data.slice(pasteStart.length).replace(pasteEnd, '');
  // eslint-disable-next-line no-control-regex
  if (data && !/[\x00-\x1f\x7f]/.test(data)) return data;
  return decodeKittyPrintable(data);
}
