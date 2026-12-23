import { describe, expect, it } from 'vitest';
import { terminalInput } from './keys.js';

const normal = { applicationCursorKeys: false, bracketedPaste: false };
const nvim = { applicationCursorKeys: true, bracketedPaste: true };

describe('terminalInput', () => {
  it('passes typed text and legacy control bytes through', () => {
    expect(terminalInput('a', normal)).toBe('a');
    expect(terminalInput('héllo', normal)).toBe('héllo');
    expect(terminalInput('\x01', normal)).toBe('\x01');
    expect(terminalInput('\r', normal)).toBe('\r');
    expect(terminalInput('\x1b', normal)).toBe('\x1b');
    expect(terminalInput('\x7f', normal)).toBe('\x7f');
    expect(terminalInput('\x1ba', normal)).toBe('\x1ba');
  });

  it('sends arrows in the cursor-key mode the program chose', () => {
    expect(terminalInput('\x1b[A', normal)).toBe('\x1b[A');
    expect(terminalInput('\x1b[A', nvim)).toBe('\x1bOA');
    expect(terminalInput('\x1bOD', normal)).toBe('\x1b[D');
    expect(terminalInput('\x1b[1;5C', nvim)).toBe('\x1b[1;5C');
  });

  it('turns Kitty-protocol keys into the bytes a legacy terminal sends', () => {
    expect(terminalInput('\x1b[97;5u', normal)).toBe('\x01'); // Ctrl+A
    expect(terminalInput('\x1b[13u', normal)).toBe('\r');
    expect(terminalInput('\x1b[27u', normal)).toBe('\x1b');
    expect(terminalInput('\x1b[127u', normal)).toBe('\x7f');
    expect(terminalInput('\x1b[9;2u', normal)).toBe('\x1b[Z'); // Shift+Tab
    expect(terminalInput('\x1b[97;3u', normal)).toBe('\x1ba'); // Alt+A
    expect(terminalInput('\x1b[91;5u', normal)).toBe('\x1b'); // Ctrl+[
    expect(terminalInput('\x1b[93;5u', normal)).toBe('\x1d'); // Ctrl+]
    expect(terminalInput('\x1b[32;5u', normal)).toBe('\x00'); // Ctrl+Space
    expect(terminalInput('\x1b[97:65;2u', normal)).toBe('A'); // Shift+A, with its shifted key
    expect(terminalInput('\x1b[27;5;114~', normal)).toBe('\x12'); // modifyOtherKeys Ctrl+R

    // Ctrl with a key that has no control byte stays CSI u, numbered by that key, never by its name.
    expect(terminalInput('\x1b[13;5u', normal)).toBe('\x1b[13;5u'); // Ctrl+Enter
    expect(terminalInput('\x1b[9;5u', normal)).toBe('\x1b[9;5u'); // Ctrl+Tab
    expect(terminalInput('\x1b[127;5u', normal)).toBe('\x1b[127;5u'); // Ctrl+Backspace
    expect(terminalInput('\x1b[27;5u', normal)).toBe('\x1b[27;5u'); // Ctrl+Escape
    expect(terminalInput('\x1b[49;5u', normal)).toBe('\x1b[49;5u'); // Ctrl+1
    expect(terminalInput('\x1b[27;5;13~', normal)).toBe('\x1b[13;5u'); // modifyOtherKeys Ctrl+Enter
  });

  it('keeps modifiers on navigation and function keys', () => {
    expect(terminalInput('\x1b[3~', normal)).toBe('\x1b[3~');
    expect(terminalInput('\x1b[5;5~', normal)).toBe('\x1b[5;5~');
    expect(terminalInput('\x1bOP', normal)).toBe('\x1bOP');
    expect(terminalInput('\x1b[1;2P', normal)).toBe('\x1b[1;2P');
    expect(terminalInput('\x1b[15~', normal)).toBe('\x1b[15~');
  });

  it('drops key releases and modifier keys pressed alone', () => {
    expect(terminalInput('\x1b[97;1:3u', normal)).toBe('');
    expect(terminalInput('\x1b[57441u', normal)).toBe('');
  });

  it('sends Kitty keys as they are to a program that turned the protocol on', () => {
    const kitty = { ...normal, keyboardFlags: 1 };
    expect(terminalInput('\x1b[13;2u', normal)).toBe('\r');
    expect(terminalInput('\x1b[13;2u', kitty)).toBe('\x1b[13;2u');
    expect(terminalInput('\x1b[13;5u', kitty)).toBe('\x1b[13;5u');
    expect(terminalInput('a', kitty)).toBe('a');
    // Releases only when it asked for them too.
    expect(terminalInput('\x1b[97;1:3u', kitty)).toBe('');
    expect(terminalInput('\x1b[97;1:3u', { ...normal, keyboardFlags: 3 })).toBe('\x1b[97;1:3u');
    expect(terminalInput('\x1b[57441u', kitty)).toBe('');
  });

  it('brackets a paste only when the program asked', () => {
    const paste = '\x1b[200~line 1\nline 2\x1b[201~';
    expect(terminalInput(paste, nvim)).toBe(paste);
    expect(terminalInput(paste, normal)).toBe('line 1\nline 2');
  });
});
