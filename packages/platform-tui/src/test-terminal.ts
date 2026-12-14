import { StdinBuffer } from '@earendil-works/pi-tui';
import type { Terminal } from '@earendil-works/pi-tui';
import xterm from '@xterm/headless';
import chalk from 'chalk';
import { startPlatformTui } from './index.js';
import type { PlatformTuiOptions } from './index.js';

// Tests aren't a TTY; the real renderer still emits truecolor so the screen keeps its colors.
chalk.level = 3;

export interface TestApp {
  /** The visible screen as plain text, one line per row. */
  lastFrame(): string;
  /** Every screen the terminal showed, oldest first, as plain text. */
  frames: string[];
  stdin: { write(data: string): void };
  /** The foreground color (`#rrggbb`) of the first cell where `text` appears, if any. */
  colorOf(text: string): string | undefined;
  /** The background color (`#rrggbb`) of the first cell where `text` appears, if any. */
  backgroundOf(text: string): string | undefined;
  /** Whether the first cell of the first occurrence of text is bold. */
  isBold(text: string): boolean;
  resize(columns: number, rows: number): void;
  /** Resolves when the app quits (Ctrl+Q). */
  done: Promise<void>;
  unmount(): void;
}

const hex = (value: number) => `#${value.toString(16).padStart(6, '0')}`;

/**
 * Runs the real app through pi-tui's differential renderer into a headless xterm, feeding keys through
 * the same StdinBuffer splitting `ProcessTerminal` uses. What tests read is what a terminal shows.
 */
export function renderApp(options: PlatformTuiOptions, size = { columns: 100, rows: 40 }): TestApp {
  const screen = new xterm.Terminal({ cols: size.columns, rows: size.rows, scrollback: 0, allowProposedApi: true });
  let onInput: ((data: string) => void) | undefined;
  let onResize: (() => void) | undefined;
  let columns = size.columns;
  let rows = size.rows;
  const input = new StdinBuffer({ timeout: 10 });
  input.on('data', sequence => onInput?.(sequence));
  input.on('paste', content => onInput?.(`\x1b[200~${content}\x1b[201~`));
  const terminal: Terminal = {
    start(input, resize) {
      onInput = input;
      onResize = resize;
    },
    stop() {},
    async drainInput() {},
    // Parsed synchronously, so a frame is readable as soon as the renderer has written it.
    write: data => {
      (screen as unknown as { _core: { writeSync(data: string): void } })._core.writeSync(data);
      frames.push(text());
    },
    get columns() {
      return columns;
    },
    get rows() {
      return rows;
    },
    kittyProtocolActive: false,
    moveBy() {},
    hideCursor() {},
    showCursor() {},
    clearLine() {},
    clearFromCursor() {},
    clearScreen() {},
    setTitle() {},
    setProgress() {},
  };

  const frames: string[] = [];
  const buffer = () => screen.buffer.active;
  const lines = () =>
    Array.from(
      { length: rows },
      (_, row) =>
        buffer()
          .getLine(buffer().viewportY + row)
          ?.translateToString(true) ?? '',
    );
  const find = (text: string) => {
    const all = lines();
    for (let row = 0; row < all.length; row++) {
      const column = all[row]!.indexOf(text);
      if (column !== -1)
        return buffer()
          .getLine(buffer().viewportY + row)
          ?.getCell(column);
    }
    return undefined;
  };

  const text = () =>
    lines()
      .map(line => line.trimEnd())
      .join('\n');

  const { done, stop, tui } = startPlatformTui(options, terminal);
  // Input is handled synchronously; paint its result right away, as a terminal would see it next.
  const renderNow = () => (tui as unknown as { doRender(): void }).doRender();

  return {
    lastFrame: text,
    frames,
    stdin: {
      write: data => {
        input.process(data);
        renderNow();
      },
    },
    colorOf(text) {
      const cell = find(text);
      return cell?.isFgRGB() ? hex(cell.getFgColor()) : undefined;
    },
    backgroundOf(text) {
      const cell = find(text);
      return cell?.isBgRGB() ? hex(cell.getBgColor()) : undefined;
    },
    isBold(text) {
      return Boolean(find(text)?.isBold());
    },
    resize(nextColumns, nextRows) {
      columns = nextColumns;
      rows = nextRows;
      screen.resize(nextColumns, nextRows);
      onResize?.();
      renderNow();
    },
    done,
    unmount() {
      input.destroy();
      stop();
      screen.dispose();
    },
  };
}
