import { isKeyRelease, parseKey } from '@earendil-works/pi-tui';
import { textOf } from '../components/keys.js';

export interface InputModes {
  /** DECCKM: arrows and Home/End as `ESC O x`. */
  applicationCursorKeys: boolean;
  /** The program wants pastes wrapped in `ESC [200~` … `ESC [201~`. */
  bracketedPaste: boolean;
  /**
   * The Kitty keyboard flags the program turned on (1 disambiguates keys, 2 reports releases). With
   * them on, keys legacy bytes can't tell apart (Shift+Enter, Ctrl+Enter) reach it as Kitty sends them.
   */
  keyboardFlags?: number;
}

const PASTE_START = '\x1b[200~';
// eslint-disable-next-line no-control-regex
const KITTY = /^\x1b\[[\d:;]+u$/;

// Keys the Workstation's terminal can send in the Kitty protocol or as modifyOtherKeys, which the
// program in the pane didn't ask for and may not read.
// eslint-disable-next-line no-control-regex
const EXTENDED = /^\x1b\[(?:[\d:;]+u|27;\d+;\d+~)$/;

const CURSOR: Record<string, string> = { up: 'A', down: 'B', right: 'C', left: 'D', home: 'H', end: 'F' };
const TILDE: Record<string, number> = {
  insert: 2,
  delete: 3,
  pageUp: 5,
  pageDown: 6,
  f5: 15,
  f6: 17,
  f7: 18,
  f8: 19,
  f9: 20,
  f10: 21,
  f11: 23,
  f12: 24,
};
const SS3_FUNCTION: Record<string, string> = { f1: 'P', f2: 'Q', f3: 'R', f4: 'S' };
const PLAIN: Record<string, string> = { enter: '\r', tab: '\t', escape: '\x1b', backspace: '\x7f', space: ' ' };
const CONTROL_PUNCTUATION: Record<string, string> = {
  '@': '\x00',
  '[': '\x1b',
  '\\': '\x1c',
  ']': '\x1d',
  '^': '\x1e',
  _: '\x1f',
  '/': '\x1f',
  '?': '\x7f',
};

/** Encodes a parsed key id (`ctrl+shift+up`, `alt+x`, `f5`) the way xterm sends it. */
function encode(id: string, modes: InputModes): string | undefined {
  const parts = id.split('+');
  const name = parts.pop()!;
  const shift = parts.includes('shift');
  const alt = parts.includes('alt');
  const ctrl = parts.includes('ctrl');
  const modifier = 1 + (shift ? 1 : 0) + (alt ? 2 : 0) + (ctrl ? 4 : 0);

  if (CURSOR[name]) {
    if (modifier > 1) return `\x1b[1;${modifier}${CURSOR[name]}`;
    return `${modes.applicationCursorKeys ? '\x1bO' : '\x1b['}${CURSOR[name]}`;
  }
  if (TILDE[name] !== undefined) return `\x1b[${TILDE[name]}${modifier > 1 ? `;${modifier}` : ''}~`;
  if (SS3_FUNCTION[name])
    return modifier > 1 ? `\x1b[1;${modifier}${SS3_FUNCTION[name]}` : `\x1bO${SS3_FUNCTION[name]}`;
  if (name === 'tab' && shift && !ctrl) return `${alt ? '\x1b' : ''}\x1b[Z`;

  let base = PLAIN[name];
  if (base === undefined) {
    if ([...name].length !== 1) return undefined;
    base = shift ? name.toUpperCase() : name;
  }
  if (ctrl) {
    if (name === 'space') base = '\x00';
    else if (/^[a-z]$/i.test(name)) base = String.fromCharCode(name.toLowerCase().charCodeAt(0) & 0x1f);
    else if (CONTROL_PUNCTUATION[name]) base = CONTROL_PUNCTUATION[name];
    // Ctrl with anything else has no legacy byte; CSI u is the one encoding that carries it.
    else return `\x1b[${base.codePointAt(0)};${modifier}u`;
  }
  return alt ? `\x1b${base}` : base;
}

/**
 * Turns one key or paste the Workstation received into what a terminal would send the program in the
 * pane. Kitty-protocol and modifyOtherKeys sequences become legacy encodings (key releases are
 * dropped) unless the program turned the Kitty protocol on, arrows follow the program's cursor-key
 * mode, and pastes are bracketed when it asked.
 */
export function terminalInput(data: string, modes: InputModes): string {
  if (data.startsWith(PASTE_START)) {
    const text = textOf(data) ?? '';
    return modes.bracketedPaste ? `${PASTE_START}${text}\x1b[201~` : text;
  }
  const flags = modes.keyboardFlags ?? 0;
  if (isKeyRelease(data)) return flags & 2 && KITTY.test(data) ? data : '';
  const text = textOf(data);
  // Kitty numbers keys with no character (a modifier pressed alone) in the private use area.
  if (text !== undefined) return EXTENDED.test(data) && /^[\uE000-\uF8FF]$/.test(text) ? '' : text;
  if (flags & 1 && KITTY.test(data)) return data;
  const id = parseKey(data);
  const encoded = id ? encode(id, modes) : undefined;
  if (encoded !== undefined) return encoded;
  // Legacy bytes the parser doesn't name pass through; extended ones it can't name (a modifier key
  // pressed alone) mean nothing to the program.
  return EXTENDED.test(data) ? '' : data;
}
