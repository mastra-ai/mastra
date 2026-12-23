import type { IPty } from '@lydell/node-pty';
import xterm from '@xterm/headless';
import type { IBufferCell } from '@xterm/headless';
import type { TerminalMouseEvent } from '../mastracode/sgr.js';
import type { InputModes } from './keys.js';

export interface TerminalPaneOptions {
  file: string;
  args?: string[];
  cwd?: string;
  env?: Record<string, string | undefined>;
  cols: number;
  rows: number;
  /** Starts the program under a PTY: node-pty's `spawn`, from `loadPty()` or a stand-in. */
  spawn: PtySpawn;
}

export type PtySpawn = typeof import('@lydell/node-pty').spawn;

let pty: Promise<PtySpawn> | undefined;

/**
 * The PTY binding, loaded on first use rather than with the Workstation: its native binary comes in a
 * per-platform optional package, and without it only the editor is off.
 */
export function loadPty(): Promise<PtySpawn> {
  pty ??= import('@lydell/node-pty').then(
    module => module.spawn,
    (error: unknown) => {
      pty = undefined;
      const reason = error instanceof Error ? error.message : String(error);
      throw new Error(
        `Terminal panes (Mastra Code and the editor) need a native terminal binding for ${process.platform}-${process.arch}, and @lydell/node-pty couldn't load one: ${reason}`,
      );
    },
  );
  return pty;
}

export interface TerminalExit {
  exitCode: number;
  signal?: number;
}

const ESC = '\x1b[';

const MOUSE_BUTTONS: Record<string, number> = { wheelUp: 64, wheelDown: 65, wheelLeft: 66, wheelRight: 67 };

/**
 * Forwards a mouse report to the program in `pane`, at `row` and `col` counted from the pane's top
 * left, when the program asked for mouse reports. Returns whether it was sent.
 */
export function forwardMouse(pane: TerminalPane, event: TerminalMouseEvent, row: number, col: number): boolean {
  if (row < 0 || pane.mouseTracking === 'none') return false;
  const button = MOUSE_BUTTONS[event.kind] ?? event.button;
  if (button === undefined || event.kind === 'move') return false;
  const code =
    button + (event.kind === 'drag' ? 32 : 0) + (event.shift ? 4 : 0) + (event.alt ? 8 : 0) + (event.ctrl ? 16 : 0);
  pane.write(`\x1b[<${code};${col + 1};${row + 1}${event.kind === 'release' ? 'm' : 'M'}`);
  return true;
}

/**
 * The SGR parameters for a cell's colors and attributes. The cursor is the cell drawn the other way
 * round, so it stays visible on text the program already shows inverse (a selection, a status line).
 */
function sgr(cell: IBufferCell, isCursor = false): string {
  const params: (number | string)[] = [];
  if (cell.isBold()) params.push(1);
  if (cell.isDim()) params.push(2);
  if (cell.isItalic()) params.push(3);
  if (cell.isUnderline()) params.push(4);
  if (cell.isBlink()) params.push(5);
  if (Boolean(cell.isInverse()) !== isCursor) params.push(7);
  if (cell.isInvisible()) params.push(8);
  if (cell.isStrikethrough()) params.push(9);
  if (cell.isOverline()) params.push(53);
  if (cell.isFgRGB()) {
    const rgb = cell.getFgColor();
    params.push(`38;2;${(rgb >> 16) & 255};${(rgb >> 8) & 255};${rgb & 255}`);
  } else if (cell.isFgPalette()) {
    const index = cell.getFgColor();
    params.push(index < 8 ? 30 + index : index < 16 ? 90 + index - 8 : `38;5;${index}`);
  }
  if (cell.isBgRGB()) {
    const rgb = cell.getBgColor();
    params.push(`48;2;${(rgb >> 16) & 255};${(rgb >> 8) & 255};${rgb & 255}`);
  } else if (cell.isBgPalette()) {
    const index = cell.getBgColor();
    params.push(index < 8 ? 40 + index : index < 16 ? 100 + index - 8 : `48;5;${index}`);
  }
  return params.join(';');
}

/**
 * A program running under a PTY, parsed by a headless xterm and painted as styled lines. The pane shows
 * the program's own colors. Knows nothing about what runs inside it.
 */
export class TerminalPane {
  readonly exited: Promise<TerminalExit>;
  #pty: IPty;
  #terminal: InstanceType<typeof xterm.Terminal>;
  #listeners = new Set<() => void>();
  #cursorHidden = false;
  /** The Kitty keyboard flags the program pushed, newest last. */
  #keyboard: number[] = [];
  #exit: TerminalExit | undefined;
  #disposed = false;
  #osc = new Map<number, Set<(data: string) => void>>();

  constructor(options: TerminalPaneOptions) {
    this.#terminal = new xterm.Terminal({
      cols: options.cols,
      rows: options.rows,
      scrollback: 0,
      allowProposedApi: true,
    });
    // Cursor visibility (DECTCEM) isn't in the public modes, so track it; false lets xterm handle it too.
    for (const final of ['h', 'l'] as const) {
      this.#terminal.parser.registerCsiHandler({ prefix: '?', final }, params => {
        if (params.includes(25)) this.#cursorHidden = final === 'l';
        return false;
      });
    }
    // The Kitty keyboard protocol: a program asks which flags are on, and pushes, pops and sets them.
    // The headless emulator doesn't implement it, so the pane answers and keeps the stack.
    this.#terminal.parser.registerCsiHandler({ prefix: '?', final: 'u' }, () => {
      this.#pty.write(`\x1b[?${this.keyboardFlags}u`);
      return true;
    });
    this.#terminal.parser.registerCsiHandler({ prefix: '>', final: 'u' }, params => {
      this.#keyboard.push(Number(params[0] ?? 0) || 0);
      return true;
    });
    this.#terminal.parser.registerCsiHandler({ prefix: '<', final: 'u' }, params => {
      const count = Math.max(1, Number(params[0] ?? 1) || 1);
      this.#keyboard.splice(Math.max(0, this.#keyboard.length - count));
      return true;
    });
    this.#terminal.parser.registerCsiHandler({ prefix: '=', final: 'u' }, params => {
      const flags = Number(params[0] ?? 0) || 0;
      const mode = Number(params[1] ?? 1) || 1;
      const current = this.keyboardFlags;
      const next = mode === 2 ? current | flags : mode === 3 ? current & ~flags : flags;
      if (this.#keyboard.length) this.#keyboard[this.#keyboard.length - 1] = next;
      else this.#keyboard.push(next);
      return true;
    });
    const env: Record<string, string> = {};
    for (const [key, value] of Object.entries({
      ...process.env,
      TERM: 'xterm-256color',
      COLORTERM: 'truecolor',
      ...options.env,
    }))
      if (value !== undefined) env[key] = value;
    this.#pty = options.spawn(options.file, options.args ?? [], {
      name: 'xterm-256color',
      cols: options.cols,
      rows: options.rows,
      cwd: options.cwd,
      env,
    });
    this.#pty.onData(data => {
      if (!this.#disposed) this.#terminal.write(data, () => this.#emit());
    });
    // Replies to the program's queries (cursor position, device attributes); programs like nvim wait on them.
    this.#terminal.onData(data => {
      if (!this.#exit) this.#pty.write(data);
    });
    this.exited = new Promise(resolve => {
      this.#pty.onExit(({ exitCode, signal }) => {
        this.#exit = { exitCode, signal: signal || undefined };
        resolve(this.#exit);
        this.#emit();
      });
    });
  }

  get cols(): number {
    return this.#terminal.cols;
  }

  get rows(): number {
    return this.#terminal.rows;
  }

  get exit(): TerminalExit | undefined {
    return this.#exit;
  }

  /** Mouse reporting the program asked for, so a host knows whether to forward clicks. */
  get mouseTracking(): 'none' | 'x10' | 'vt200' | 'drag' | 'any' {
    return this.#terminal.modes.mouseTrackingMode;
  }

  /** The Kitty keyboard flags the program turned on; 0 when it uses legacy key encodings. */
  get keyboardFlags(): number {
    return this.#keyboard.at(-1) ?? 0;
  }

  /** Input modes the program set, which decide how keys and pastes are encoded for it. */
  get inputModes(): InputModes {
    const { applicationCursorKeysMode, bracketedPasteMode } = this.#terminal.modes;
    return {
      applicationCursorKeys: applicationCursorKeysMode,
      bracketedPaste: bracketedPasteMode,
      keyboardFlags: this.keyboardFlags,
    };
  }

  /**
   * Called with the data of each `OSC <code> ; <data>` the program writes, such as a message from the
   * editor's profile; returns an unsubscribe function. The sequence is swallowed, never drawn.
   */
  onOsc(code: number, listener: (data: string) => void): () => void {
    let listeners = this.#osc.get(code);
    if (!listeners) {
      const added = new Set<(data: string) => void>();
      listeners = added;
      this.#osc.set(code, added);
      this.#terminal.parser.registerOscHandler(code, data => {
        for (const listen of added) listen(data);
        return true;
      });
    }
    listeners.add(listener);
    return () => listeners.delete(listener);
  }

  /** Called whenever the screen changes or the program exits; returns an unsubscribe function. */
  onChange(listener: () => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  /** Input for the program, as a terminal would send it. */
  write(data: string): void {
    if (!this.#exit && !this.#disposed) this.#pty.write(data);
  }

  resize(cols: number, rows: number): void {
    cols = Math.max(1, Math.floor(cols));
    rows = Math.max(1, Math.floor(rows));
    if (this.#disposed || (cols === this.#terminal.cols && rows === this.#terminal.rows)) return;
    this.#terminal.resize(cols, rows);
    if (!this.#exit) this.#pty.resize(cols, rows);
    this.#emit();
  }

  /** The screen as `height` styled lines of `width` columns; resizes first when the size changed. */
  render(width: number, height: number, showCursor = true): string[] {
    this.resize(width, height);
    const buffer = this.#terminal.buffer.active;
    const cursorRow = showCursor && !this.#cursorHidden && !this.#exit ? buffer.cursorY : -1;
    const lines: string[] = [];
    let cell: IBufferCell | undefined;
    for (let row = 0; row < height; row++) {
      const line = buffer.getLine(buffer.baseY + row);
      let out = '';
      let style = '';
      let used = 0;
      for (let col = 0; line && col < this.#terminal.cols && used < width; col++) {
        cell = line.getCell(col, cell);
        if (!cell) break;
        const cellWidth = cell.getWidth();
        // The second half of a wide character; its first half already painted both columns.
        if (cellWidth === 0) continue;
        if (used + cellWidth > width) break;
        const next = sgr(cell, row === cursorRow && col === buffer.cursorX);
        if (next !== style) {
          out += `${ESC}0${next ? `;${next}` : ''}m`;
          style = next;
        }
        out += cell.getChars() || ' ';
        used += cellWidth;
      }
      if (used < width) {
        if (row === cursorRow && buffer.cursorX >= used && buffer.cursorX < width) {
          if (style) out += `${ESC}0m`;
          out += ' '.repeat(buffer.cursorX - used) + `${ESC}7m ${ESC}0m` + ' '.repeat(width - buffer.cursorX - 1);
          style = '';
        } else {
          if (style) out += `${ESC}0m`;
          out += ' '.repeat(width - used);
          style = '';
        }
      }
      if (style) out += `${ESC}0m`;
      lines.push(out);
    }
    return lines;
  }

  /** Kills the program and frees the emulator. */
  dispose(): void {
    if (this.#disposed) return;
    this.#disposed = true;
    this.#listeners.clear();
    if (!this.#exit) {
      try {
        this.#pty.kill();
      } catch {
        // Already gone.
      }
    }
    this.#terminal.dispose();
  }

  #emit(): void {
    for (const listener of this.#listeners) listener();
  }
}
