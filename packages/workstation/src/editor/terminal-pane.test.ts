import { execFileSync } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { visibleWidth } from '@earendil-works/pi-tui';
import { afterEach, describe, expect, it } from 'vitest';
import { terminalInput } from './keys.js';
import { loadPty, TerminalPane } from './terminal-pane.js';
import type { TerminalPaneOptions } from './terminal-pane.js';

const plain = (line: string) => line.replace(/\x1b\[[0-9;]*m/g, '');
/** Whether the lines paint a cursor: a cell drawn inverse. */
const cursor = (lines: string[]) => /\x1b\[0(;\d+)*;7m|\x1b\[7m/.test(lines.join(''));

const spawn = await loadPty();
const panes: TerminalPane[] = [];
afterEach(() => {
  for (const pane of panes.splice(0)) pane.dispose();
});

function open(script: string, options: Partial<TerminalPaneOptions> = {}) {
  const pane = new TerminalPane({ spawn, file: '/bin/sh', args: ['-c', script], cols: 80, rows: 24, ...options });
  panes.push(pane);
  const screen = () => pane.render(pane.cols, pane.rows);
  /** Resolves with the screen once `test` holds for it, re-checking on every change. */
  const until = (test: (lines: string[]) => boolean, timeout = 10_000) =>
    new Promise<string[]>((resolve, reject) => {
      const check = () => {
        const lines = screen();
        if (!test(lines)) return false;
        stop();
        clearTimeout(timer);
        resolve(lines);
        return true;
      };
      const stop = pane.onChange(check);
      const timer = setTimeout(() => {
        stop();
        reject(new Error(`Timed out; screen was:\n${screen().map(plain).join('\n')}`));
      }, timeout);
      check();
    });
  const showing = (text: string, timeout?: number) =>
    until(lines => lines.some(line => plain(line).includes(text)), timeout);
  return { pane, screen, until, showing };
}

describe('TerminalPane', () => {
  it("paints the program's colors and honors cursor movement", async () => {
    const { pane, showing } = open(
      String.raw`printf '\033[31mred\033[0m \033[1;38;2;1;2;3mrgb\033[0m \033[48;5;200mpal\033[0m\033[3;5HX\033[5;1Hdone'; sleep 5`,
    );
    const lines = await showing('done');
    expect(plain(lines[0]!).trimEnd()).toBe('red rgb pal');
    expect(lines[0]).toContain('\x1b[0;31mred');
    expect(lines[0]).toContain('\x1b[0;1;38;2;1;2;3mrgb');
    expect(lines[0]).toContain('\x1b[0;48;5;200mpal');
    expect(plain(lines[2]!).indexOf('X')).toBe(4);
    for (const line of lines) expect(visibleWidth(line)).toBe(pane.cols);
  });

  it('shows the cursor until the program hides it, or the host asks for none', async () => {
    const { showing, pane } = open(String.raw`printf 'ab'; read x; printf '\033[?25lhidden'; sleep 5`);
    const lines = await showing('ab');
    expect(cursor(lines)).toBe(true);
    expect(cursor(pane.render(80, 24, false))).toBe(false);
    pane.write('\r');
    expect(cursor(await showing('hidden'))).toBe(false);
  });

  it('shows the cursor on text the program draws inverse by drawing that cell normally', async () => {
    const { showing } = open(String.raw`printf '\033[7mselected\033[0m done\033[1;3H'; sleep 5`);
    const lines = await showing('done');
    // "se" and "ected" stay inverse; the cursor's "l" is the one cell drawn without it.
    expect(lines[0]).toMatch(/^\x1b\[0;7mse\x1b\[0ml\x1b\[0;7mected\x1b\[0m done/);
  });

  it('switches to the alternate screen and back', async () => {
    const { pane, showing, until } = open(
      String.raw`printf 'main screen'; printf '\033[?1049h\033[Hfull-screen app'; read x; printf '\033[?1049l'; sleep 5`,
    );
    let lines = await showing('full-screen app');
    expect(lines.map(plain).join('\n')).not.toContain('main screen');
    pane.write('\r');
    lines = await until(lines => lines.some(line => plain(line).includes('main screen')));
    expect(lines.map(plain).join('\n')).not.toContain('full-screen app');
  });

  it('scrolls only inside a scroll region', async () => {
    const { showing } = open(
      String.raw`printf '\033[1;1Htop\033[6;1Hbottom\033[2;5r\033[5;1H'; for n in 1 2 3 4 5 6; do printf '\nrow %s' $n; done; printf '\033[r\033[8;1Hdone'; sleep 5`,
      { rows: 8 },
    );
    const lines = (await showing('done')).map(line => plain(line).trimEnd());
    expect(lines.slice(0, 6)).toEqual(['top', 'row 3', 'row 4', 'row 5', 'row 6', 'bottom']);
  });

  it('keeps wide characters to their columns', async () => {
    const { pane, showing } = open(`printf '漢字 wide|'; sleep 5`, { cols: 20 });
    const lines = await showing('wide|');
    expect(plain(lines[0]!).trimEnd()).toBe('漢字 wide|');
    for (const line of lines) expect(visibleWidth(line)).toBe(pane.cols);
  });

  it('sends typed input to the program', async () => {
    const { pane, showing } = open(`read line; echo "got $line"; sleep 5`);
    pane.write('hello\r');
    await showing('got hello');
  });

  it("answers the program's terminal queries", async () => {
    const { showing } = open(
      String.raw`stty raw -echo; printf '\033[6n'; reply=$(dd bs=1 count=6 2>/dev/null); stty sane; printf '\nreply %s\n' "$(printf '%s' "$reply" | tr '\033' E)"; sleep 5`,
    );
    await showing('reply E[1;1R');
  });

  it('keeps the Kitty keyboard flags a program pushes, and tells it which are on', async () => {
    const { pane, showing } = open(
      String.raw`stty raw -echo; printf '\033[>1u\033[>5u\033[?u'; reply=$(dd bs=1 count=5 2>/dev/null); printf '\033[<u'; stty sane; printf '\nreply %s\n' "$(printf '%s' "$reply" | tr '\033' E)"; sleep 5`,
    );
    await showing('reply E[?5u');
    expect(pane.keyboardFlags).toBe(1);
  });

  it('gives a program that turns on the Kitty keyboard protocol keys legacy bytes lose, like Shift+Enter', async () => {
    // A pi-tui editor, as Mastra Code runs one: it asks whether the terminal speaks Kitty, then turns it on.
    const script = `import { Editor, ProcessTerminal, TUI } from '@earendil-works/pi-tui';
const s = text => text;
const tui = new TUI(new ProcessTerminal());
const editor = new Editor(tui, { borderColor: s, selectList: { selectedPrefix: s, selectedText: s, description: s, scrollInfo: s, noMatch: s } });
editor.onSubmit = text => { tui.stop(); process.stdout.write('sent ' + JSON.stringify(text) + '\\n'); setTimeout(() => process.exit(0), 50); };
tui.addChild(editor);
tui.setFocus(editor);
tui.start();`;
    const pane = new TerminalPane({
      spawn,
      file: process.execPath,
      args: ['--input-type=module', '-e', script],
      // The script imports pi-tui, which resolves from this package, wherever the tests run from.
      cwd: fileURLToPath(new URL('../..', import.meta.url)),
      cols: 80,
      rows: 24,
    });
    panes.push(pane);
    await expect.poll(() => pane.keyboardFlags, { timeout: 10_000 }).toBeGreaterThan(0);
    // What the Workstation's own terminal sends for a, Shift+Enter, b, then Enter.
    for (const key of ['a', '\x1b[13;2u', 'b', '\r']) pane.write(terminalInput(key, pane.inputModes));
    await expect.poll(() => pane.render(80, 24).map(plain).join('\n'), { timeout: 10_000 }).toContain('sent "a\\nb"');
  }, 30_000);

  it('redraws at a new size and tells the program', async () => {
    const { pane, showing } = open(`stty size; read x; stty size; sleep 5`);
    await showing('24 80');
    const lines = pane.render(120, 40);
    expect(lines).toHaveLength(40);
    for (const line of lines) expect(visibleWidth(line)).toBe(120);
    pane.write('\r');
    await showing('40 120');
  });

  it('keeps every line of a large burst', async () => {
    const { until } = open('seq 1 50000; printf end', { rows: 10 });
    const lines = await until(lines => lines.some(line => plain(line).startsWith('end')), 30_000);
    expect(lines.map(line => plain(line).trimEnd())).toEqual([
      ...Array.from({ length: 9 }, (_, index) => String(49992 + index)),
      'end',
    ]);
  });

  it('surfaces the exit and stops showing a cursor', async () => {
    const { pane, until } = open(`printf 'bye'; exit 3`);
    let changes = 0;
    pane.onChange(() => changes++);
    await expect(pane.exited).resolves.toEqual({ exitCode: 3 });
    expect(pane.exit).toEqual({ exitCode: 3 });
    const lines = await until(lines => plain(lines[0]!).startsWith('bye'));
    expect(changes).toBeGreaterThan(0);
    expect(cursor(lines)).toBe(false);
    pane.write('ignored');
  });

  it('kills the program when disposed', async () => {
    const { pane, showing } = open(`echo running; sleep 100`);
    await showing('running');
    pane.dispose();
    const exit = await pane.exited;
    expect(exit.exitCode !== 0 || exit.signal !== undefined).toBe(true);
  });

  const nvim = (() => {
    try {
      return execFileSync('nvim', ['--version'], { encoding: 'utf8' }).split('\n')[0];
    } catch {
      return undefined;
    }
  })();
  if (!nvim) console.info('Skipping the Neovim test: nvim --version failed, so nvim is not installed here.');

  it.skipIf(!nvim)('runs Neovim on its alternate screen', async () => {
    // Its own state directory, made up front: Neovim racing another to create it writes nvim.log to the cwd.
    const state = mkdtempSync(join(tmpdir(), 'workstation-nvim-state-'));
    const { pane, showing, until } = open('mkdir -p "$XDG_STATE_HOME/nvim/logs" && exec nvim --clean', {
      cols: 100,
      rows: 30,
      env: { XDG_STATE_HOME: state },
    });
    const lines = await showing('NVIM v');
    // Neovim's intro screen starts every empty line with a tilde.
    expect(lines.filter(line => plain(line).startsWith('~')).length).toBeGreaterThan(10);
    pane.write('ihello from the pane\x1b');
    await showing('hello from the pane');
    pane.write(':q!\r');
    await expect(pane.exited).resolves.toMatchObject({ exitCode: 0 });
    await until(lines => !lines.some(line => plain(line).includes('hello from the pane')));
  });
});
