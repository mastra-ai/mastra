import { TUI } from '@earendil-works/pi-tui';
import type { Terminal } from '@earendil-works/pi-tui';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const settings = vi.hoisted(() => ({ theme: 'auto' as string | undefined }));

vi.mock('@mastra/code-sdk/onboarding/settings', () => ({
  loadSettings: () => ({ preferences: { theme: settings.theme } }),
  saveSettings: vi.fn(),
}));

import { installThemeSync } from '../theme-sync.js';
import type { ThemeSync } from '../theme-sync.js';
import { applyThemeMode, getContrastBg, getThemeMode } from '../theme.js';

const LIGHT_REPORT = '\x1b[?997;2n';
const DARK_REPORT = '\x1b[?997;1n';

/** A terminal at the wire level: records what the TUI writes and answers OSC 11 like a real emulator. */
function createTerminal() {
  let onInput: ((data: string) => void) | undefined;
  const terminal = {
    written: '',
    /** Background reported for OSC 11 queries, as `rgb:rrrr/gggg/bbbb`; undefined = terminal never answers. */
    background: undefined as string | undefined,
    /** Scheme reported for `CSI ? 996 n`; undefined = terminal without mode 2031 (Zed, Terminal.app). */
    scheme: undefined as 'light' | 'dark' | undefined,
    replyDelayMs: 5,
    start(input: (data: string) => void) {
      onInput = input;
    },
    stop() {
      onInput = undefined;
    },
    async drainInput() {},
    write(data: string) {
      terminal.written += data;
      if (data.includes('\x1b]11;?') && terminal.background) {
        const reply = `\x1b]11;${terminal.background}\x1b\\`;
        setTimeout(() => onInput?.(reply), terminal.replyDelayMs);
      }
      if (data.includes('\x1b[?996n') && terminal.scheme) {
        const reply = terminal.scheme === 'light' ? LIGHT_REPORT : DARK_REPORT;
        setTimeout(() => onInput?.(reply), 5);
      }
    },
    send(data: string) {
      onInput?.(data);
    },
    columns: 80,
    rows: 24,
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
  return terminal satisfies Terminal & Record<string, unknown>;
}

describe('theme follows terminal light/dark switches', () => {
  let terminal: ReturnType<typeof createTerminal>;
  let ui: TUI;
  let sync: ThemeSync;
  const originalEnvTheme = process.env.MASTRA_THEME;

  function start() {
    ui = new TUI(terminal);
    ui.start();
    sync = installThemeSync({ ui, allToolComponents: [] });
  }

  beforeEach(() => {
    delete process.env.MASTRA_THEME;
    settings.theme = 'auto';
    applyThemeMode('dark', '#000000');
    terminal = createTerminal();
  });

  afterEach(() => {
    sync?.dispose();
    ui?.stop();
    if (originalEnvTheme === undefined) delete process.env.MASTRA_THEME;
    else process.env.MASTRA_THEME = originalEnvTheme;
  });

  it('asks the terminal for color-scheme notifications while running', () => {
    start();
    expect(terminal.written).toContain('\x1b[?2031h');

    sync.dispose();
    expect(terminal.written).toContain('\x1b[?2031l');
  });

  it('switches an auto theme to light when the system switches to light', async () => {
    start();
    terminal.background = 'rgb:fafa/fafa/fafa';

    terminal.send(LIGHT_REPORT);

    await vi.waitFor(() => expect(getThemeMode()).toBe('light'));
    expect(getContrastBg()).toBe('#fafafa');
  });

  it('ends on the last appearance when the system toggles quickly', async () => {
    start();
    terminal.background = 'rgb:ffff/ffff/ffff';
    terminal.send(LIGHT_REPORT);
    terminal.background = 'rgb:1010/1010/1010';
    terminal.send(DARK_REPORT);

    await vi.waitFor(() => expect(getContrastBg()).toBe('#101010'));
    expect(getThemeMode()).toBe('dark');
  });

  it('uses the reported scheme when the terminal does not answer the background query', async () => {
    start();

    terminal.send(LIGHT_REPORT);

    await vi.waitFor(() => expect(getThemeMode()).toBe('light'), { timeout: 2000 });
  });

  it('picks the matching side of a light/dark theme pair', async () => {
    settings.theme = 'catppuccin-latte/catppuccin-mocha';
    start();
    terminal.background = 'rgb:ffff/ffff/ffff';

    terminal.send(LIGHT_REPORT);

    await vi.waitFor(() => expect(getThemeMode()).toBe('light'));
  });

  it('keeps a theme pinned to dark in settings', async () => {
    settings.theme = 'dark';
    start();
    terminal.background = 'rgb:ffff/ffff/ffff';

    terminal.send(LIGHT_REPORT);
    await new Promise(resolve => setTimeout(resolve, 50));

    expect(getThemeMode()).toBe('dark');
    expect(terminal.written).not.toContain('\x1b]11;?');
  });

  it('keeps MASTRA_THEME=dark even when settings say auto', async () => {
    process.env.MASTRA_THEME = 'dark';
    start();
    terminal.background = 'rgb:ffff/ffff/ffff';

    terminal.send(LIGHT_REPORT);
    await new Promise(resolve => setTimeout(resolve, 50));

    expect(getThemeMode()).toBe('dark');
    expect(terminal.written).not.toContain('\x1b]11;?');
  });

  it('keeps a /theme choice made while the background query is in flight', async () => {
    start();
    terminal.background = 'rgb:fafa/fafa/fafa';
    terminal.replyDelayMs = 100;

    terminal.send(LIGHT_REPORT);
    settings.theme = 'dark';
    await new Promise(resolve => setTimeout(resolve, 300));

    expect(getThemeMode()).toBe('dark');
  });

  it('keeps a queued report when resuming in a terminal that does not answer the background query', async () => {
    start();

    terminal.send(DARK_REPORT);
    terminal.send(LIGHT_REPORT);
    void sync.resume();

    await vi.waitFor(() => expect(getThemeMode()).toBe('light'), { timeout: 2000 });
  });

  it('re-checks the background on resume after a suspend', async () => {
    start();
    sync.pause();
    terminal.background = 'rgb:ffff/ffff/ffff';

    await sync.resume();

    expect(getThemeMode()).toBe('light');
    expect(getContrastBg()).toBe('#ffffff');
  });

  it('stops following the terminal once disposed', async () => {
    start();
    sync.dispose();
    terminal.background = 'rgb:ffff/ffff/ffff';

    terminal.send(LIGHT_REPORT);
    await new Promise(resolve => setTimeout(resolve, 50));

    expect(getThemeMode()).toBe('dark');
  });
});

describe('theme follows the background in terminals that send no light/dark reports', () => {
  let terminal: ReturnType<typeof createTerminal>;
  let ui: TUI;
  let sync: ThemeSync;

  async function start() {
    ui = new TUI(terminal);
    ui.start();
    sync = installThemeSync({ ui, allToolComponents: [] });
    await vi.advanceTimersByTimeAsync(1_000);
  }

  const backgroundQueries = () => terminal.written.split('\x1b]11;?').length - 1;

  beforeEach(() => {
    vi.useFakeTimers();
    delete process.env.MASTRA_THEME;
    settings.theme = 'auto';
    applyThemeMode('dark', '#000000');
    terminal = createTerminal();
    terminal.background = 'rgb:1010/1010/1010';
  });

  afterEach(() => {
    sync?.dispose();
    ui?.stop();
    vi.useRealTimers();
  });

  it('switches an auto theme to light when the background turns light', async () => {
    await start();

    terminal.background = 'rgb:fafa/fafa/fafa';
    await vi.advanceTimersByTimeAsync(5_000);

    expect(getThemeMode()).toBe('light');
    expect(getContrastBg()).toBe('#fafafa');
  });

  it('catches a switch made while Mastra Code was starting', async () => {
    ui = new TUI(terminal);
    ui.start();
    sync = installThemeSync({ ui, allToolComponents: [] });
    terminal.background = 'rgb:fafa/fafa/fafa';

    await vi.advanceTimersByTimeAsync(5_000);

    expect(getThemeMode()).toBe('light');
  });

  it('leaves terminals that send reports alone', async () => {
    terminal.scheme = 'dark';
    await start();
    const queriesAfterStartup = backgroundQueries();

    await vi.advanceTimersByTimeAsync(30_000);

    expect(backgroundQueries()).toBe(queriesAfterStartup);
  });

  it('stops asking a terminal that never answers the background query', async () => {
    terminal.background = undefined;
    await start();

    await vi.advanceTimersByTimeAsync(30_000);

    expect(backgroundQueries()).toBe(3);
  });

  it('keeps polling after an answer arrives too late', async () => {
    await start();
    terminal.replyDelayMs = 1_500;
    await vi.advanceTimersByTimeAsync(4_000);

    terminal.replyDelayMs = 5;
    terminal.background = 'rgb:fafa/fafa/fafa';
    await vi.advanceTimersByTimeAsync(5_000);

    expect(getThemeMode()).toBe('light');
  });

  it('does not query the terminal while suspended', async () => {
    await start();
    sync.pause();
    const queriesAtPause = backgroundQueries();
    terminal.background = 'rgb:fafa/fafa/fafa';

    await vi.advanceTimersByTimeAsync(30_000);

    expect(backgroundQueries()).toBe(queriesAtPause);
    expect(getThemeMode()).toBe('dark');
  });

  it('polls again after resuming', async () => {
    await start();
    sync.pause();
    await vi.advanceTimersByTimeAsync(10_000);
    const resumed = sync.resume();
    await vi.advanceTimersByTimeAsync(500);
    await resumed;
    const queriesAtResume = backgroundQueries();

    await vi.advanceTimersByTimeAsync(5_000);

    expect(backgroundQueries()).toBeGreaterThan(queriesAtResume);
  });

  it('stops asking once disposed', async () => {
    await start();
    sync.dispose();
    const queriesAtDispose = backgroundQueries();

    await vi.advanceTimersByTimeAsync(30_000);

    expect(backgroundQueries()).toBe(queriesAtDispose);
  });
});
