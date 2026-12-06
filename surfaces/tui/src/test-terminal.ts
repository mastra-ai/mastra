import type { Terminal, TUI } from '@earendil-works/pi-tui';
import { expect, vi } from 'vitest';

const ANSI = /\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)|_[^\x07]*\x07|[@-Z\\-_])/g;

/** A Terminal that keeps no screen: tests read frames from `tui.render()` and type through `input()`. */
export class TestTerminal implements Terminal {
  private onInput?: (data: string) => void;
  constructor(
    readonly columns = 100,
    readonly rows = 30,
  ) {}
  start(onInput: (data: string) => void) {
    this.onInput = onInput;
  }
  stop() {
    this.onInput = undefined;
  }
  async drainInput() {}
  write() {}
  get kittyProtocolActive() {
    return false;
  }
  moveBy() {}
  hideCursor() {}
  showCursor() {}
  clearLine() {}
  clearFromCursor() {}
  clearScreen() {}
  setTitle() {}
  setProgress() {}

  input(data: string) {
    this.onInput?.(data);
  }
  type(text: string) {
    for (const ch of text) this.input(ch);
  }
  enter = () => this.input('\r');
  escape = () => this.input('\x1b');
  down = () => this.input('\x1b[B');
  ctrlC = () => this.input('\x03');
}

/** The rendered screen as plain text. */
export function frame(tui: TUI, width = 100) {
  return tui
    .render(width)
    .map(line => line.replace(ANSI, ''))
    .join('\n');
}

/** Waits until the screen contains `text` and returns it. */
export async function screen(tui: TUI, text: string) {
  let current = '';
  await vi.waitFor(
    () => {
      current = frame(tui);
      expect(current).toContain(text);
    },
    { timeout: 3000 },
  );
  return current;
}
