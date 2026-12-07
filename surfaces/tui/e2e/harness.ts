import { StdinBuffer, TUI } from '@earendil-works/pi-tui';
import type { Terminal } from '@earendil-works/pi-tui';
import type { Credentials } from '@mastra/surface-engine/platform';
import { FakeAuth, testCredentials } from '@mastra/surface-engine/platform/testing';
import type { Terminal as Xterm } from '@xterm/headless';
import xterm from '@xterm/headless';

import { PlatformApp } from '../src/platform/app';

/** A real terminal emulator: the TUI's escape codes are applied to a screen buffer we read back. */
class EmulatedTerminal implements Terminal {
  private readonly xterm: Xterm;
  private onInput?: (data: string) => void;
  private stdin?: StdinBuffer;
  private output = Promise.resolve();
  readonly clipboard: string[] = [];

  constructor(
    readonly columns: number,
    readonly rows: number,
  ) {
    this.xterm = new xterm.Terminal({ cols: columns, rows, disableStdin: true, allowProposedApi: true });
  }

  start(onInput: (data: string) => void) {
    this.onInput = onInput;
    this.stdin = new StdinBuffer({ timeout: 10 });
    this.stdin.on('data', seq => this.onInput?.(seq));
    this.stdin.on('paste', text => this.onInput?.(`\x1b[200~${text}\x1b[201~`));
  }
  stop() {
    this.stdin?.destroy();
    this.onInput = undefined;
  }
  async drainInput() {}
  write(data: string) {
    this.output = this.output.then(() => new Promise<void>(r => this.xterm.write(data, r)));
    for (const m of data.matchAll(/\x1b\]52;c;([^\x07]*)\x07/g)) {
      this.clipboard.push(Buffer.from(m[1]!, 'base64').toString('utf8'));
    }
    if (data.includes('\x1b[6n')) {
      this.output = this.output.then(() => {
        const b = this.xterm.buffer.active;
        this.onInput?.(`\x1b[${b.cursorY + 1};${b.cursorX + 1}R`);
      });
    }
  }
  get kittyProtocolActive() {
    return false;
  }
  moveBy(lines: number) {
    if (lines > 0) this.write(`\x1b[${lines}B`);
    else if (lines < 0) this.write(`\x1b[${-lines}A`);
  }
  hideCursor() {
    this.write('\x1b[?25l');
  }
  showCursor() {
    this.write('\x1b[?25h');
  }
  clearLine() {
    this.write('\x1b[K');
  }
  clearFromCursor() {
    this.write('\x1b[J');
  }
  clearScreen() {
    this.write('\x1b[2J\x1b[H');
  }
  setTitle() {}
  setProgress() {}

  send(data: string) {
    this.stdin?.process(data);
  }

  /** The visible screen as plain text, once pending output has been applied. */
  async view() {
    await this.output;
    const buf = this.xterm.buffer.active;
    const lines: string[] = [];
    for (let i = 0; i < this.rows; i++) {
      lines.push(buf.getLine(buf.viewportY + i)?.translateToString(true) ?? '');
    }
    return lines.join('\n');
  }
}

const KEYS = { enter: '\r', escape: '\x1b', up: '\x1b[A', down: '\x1b[B', tab: '\t', space: ' ', ctrlC: '\x03' };

export interface Session {
  auth: FakeAuth;
  terminal: EmulatedTerminal;
  type(text: string): Promise<void>;
  press(key: keyof typeof KEYS): Promise<void>;
  /** Waits until the screen shows `text`, then returns the screen. */
  see(text: string, timeoutMs?: number): Promise<string>;
  /** Waits until the screen no longer shows `text`. */
  lose(text: string, timeoutMs?: number): Promise<string>;
  view(): Promise<string>;
  close(): void;
}

const tick = () => new Promise(r => setTimeout(r, 20));

async function until(view: () => Promise<string>, ok: (s: string) => boolean, what: string, timeoutMs: number) {
  const deadline = Date.now() + timeoutMs;
  let last = '';
  while (Date.now() < deadline) {
    last = await view();
    if (ok(last)) return last;
    await tick();
  }
  throw new Error(`Timed out waiting for ${what}. Screen:\n${last}`);
}

/** Boots the Platform TUI against an in-memory Platform inside an emulated terminal. */
export async function launch({
  saved = testCredentials,
  columns = 110,
  rows = 34,
}: { saved?: Credentials | null; columns?: number; rows?: number } = {}): Promise<Session> {
  const terminal = new EmulatedTerminal(columns, rows);
  const auth = new FakeAuth(saved);
  const tui = new TUI(terminal);
  const app = new PlatformApp(tui, auth, () => {});
  tui.start();
  void app.start();

  const view = () => terminal.view();
  return {
    auth,
    terminal,
    view,
    async type(text) {
      for (const ch of text) terminal.send(ch);
      await tick();
    },
    async press(key) {
      terminal.send(KEYS[key]);
      await tick();
    },
    see: (text, timeoutMs = 3000) => until(view, s => s.includes(text), `"${text}"`, timeoutMs),
    lose: (text, timeoutMs = 3000) => until(view, s => !s.includes(text), `"${text}" to disappear`, timeoutMs),
    close() {
      app.dispose();
      tui.stop();
    },
  };
}
