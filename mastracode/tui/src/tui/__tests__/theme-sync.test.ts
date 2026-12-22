import { TUI } from '@earendil-works/pi-tui';
import type { Terminal } from '@earendil-works/pi-tui';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const settings = vi.hoisted(() => ({ theme: 'auto' as string | undefined }));

vi.mock('@mastra/code-sdk/onboarding/settings', () => ({
  loadSettings: () => ({ preferences: { theme: settings.theme } }),
  saveSettings: vi.fn(),
}));

vi.mock('../custom-themes.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../custom-themes.js')>();
  return { ...actual, loadCustomTheme: vi.fn(actual.loadCustomTheme) };
});

import { loadCustomTheme } from '../custom-themes.js';
import type { TUIState } from '../state.js';
import { installThemeSync } from '../theme-sync.js';
import type { ThemeSync } from '../theme-sync.js';
import { applyThemeMode, darkTheme, getContrastBg, getThemeMode } from '../theme.js';

const LIGHT_REPORT = '\x1b[?997;2n';
const DARK_REPORT = '\x1b[?997;1n';
const FOCUS_IN = '\x1b[I';
const FOCUS_OUT = '\x1b[O';

function reportsFocus(written: string): boolean {
  return written.lastIndexOf('\x1b[?1004h') > written.lastIndexOf('\x1b[?1004l');
}

/** A terminal at the wire level: records what the TUI writes and answers OSC 11 like a real emulator. */
function createTerminal() {
  let onInput: ((data: string) => void) | undefined;
  const terminal = {
    written: '',
    /** Background reported for OSC 11 queries, as `rgb:rrrr/gggg/bbbb`; undefined = terminal never answers. */
    background: undefined as string | undefined,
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

  function start(session: Pick<TUIState, 'themePreference' | 'themePickerOpen'> = {}) {
    ui = new TUI(terminal);
    ui.start();
    sync = installThemeSync({ ui, allToolComponents: [], ...session });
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

  it('turns focus reporting on while running and off once disposed', () => {
    start();
    expect(reportsFocus(terminal.written)).toBe(true);

    sync.dispose();
    expect(reportsFocus(terminal.written)).toBe(false);
  });

  it('re-checks the background when the window regains focus', async () => {
    start();
    terminal.background = 'rgb:fafa/fafa/fafa';

    terminal.send(FOCUS_IN);

    await vi.waitFor(() => expect(getThemeMode()).toBe('light'));
    expect(getContrastBg()).toBe('#fafafa');
  });

  it('keeps focus events away from the focused component', () => {
    start();
    const handleInput = vi.fn();
    ui.setFocus({ render: () => [], invalidate() {}, handleInput });

    terminal.send(FOCUS_IN);
    terminal.send(FOCUS_OUT);
    terminal.send('a');

    expect(handleInput.mock.calls).toEqual([['a']]);
  });

  it('turns focus reporting off while suspended', async () => {
    start();

    sync.pause();
    expect(reportsFocus(terminal.written)).toBe(false);

    await sync.resume();
    expect(reportsFocus(terminal.written)).toBe(true);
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

  it('follows the /theme choice of this session over the saved preference', async () => {
    start({ themePreference: 'dark' });
    terminal.background = 'rgb:ffff/ffff/ffff';

    terminal.send(LIGHT_REPORT);
    await new Promise(resolve => setTimeout(resolve, 50));

    expect(getThemeMode()).toBe('dark');
    expect(terminal.written).not.toContain('\x1b]11;?');
  });

  it('leaves the theme picker preview alone', async () => {
    start({ themePickerOpen: true });
    terminal.background = 'rgb:ffff/ffff/ffff';

    terminal.send(LIGHT_REPORT);
    await new Promise(resolve => setTimeout(resolve, 50));

    expect(getThemeMode()).toBe('dark');
  });

  it('repaints when a pair switches to a theme with the same mode and background', async () => {
    settings.theme = 'day/night';
    const loadActualTheme = vi.mocked(loadCustomTheme).getMockImplementation();
    vi.mocked(loadCustomTheme).mockImplementation(name => ({
      ok: true,
      theme: {
        name,
        appearance: 'dark',
        bg: '#202020',
        colors: { ...darkTheme, accent: name === 'day' ? '#ffaa00' : '#0055ff' },
      },
    }));
    start();
    terminal.background = 'rgb:1010/1010/1010';
    terminal.send(DARK_REPORT);
    await vi.waitFor(() => expect(getContrastBg()).toBe('#202020'));
    const render = vi.spyOn(ui, 'requestRender');

    terminal.background = 'rgb:ffff/ffff/ffff';
    terminal.send(LIGHT_REPORT);

    await vi.waitFor(() => expect(render).toHaveBeenCalled());
    vi.mocked(loadCustomTheme).mockImplementation(loadActualTheme!);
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
