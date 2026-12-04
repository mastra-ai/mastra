import type { TerminalColorScheme } from '@earendil-works/pi-tui';
import { loadSettings } from '@mastra/code-sdk/onboarding/settings';
import {
  applyThemePreference,
  isDetectionDependentPreference,
  normalizeThemePreference,
  repaintTheme,
} from './commands/theme.js';
import type { ThemeDetectionResult } from './detect-theme.js';
import type { TUIState } from './state.js';
import { getContrastBg, getThemeMode, luminance } from './theme.js';

const BACKGROUND_QUERY_TIMEOUT_MS = 200;
const FOCUS_REPORTING_ON = '\x1b[?1004h';
const FOCUS_REPORTING_OFF = '\x1b[?1004l';
const FOCUS_IN = '\x1b[I';
const FOCUS_OUT = '\x1b[O';

export interface ThemeSync {
  /** Turn focus reporting off while the UI is stopped, so the shell doesn't receive focus events. */
  pause(): void;
  /** Re-detect the terminal background, since the appearance may have changed while paused. */
  resume(): Promise<void>;
  dispose(): void;
}

function currentThemePreference(): string {
  return normalizeThemePreference(process.env.MASTRA_THEME ?? '') || loadSettings().preferences.theme || 'auto';
}

function toHexColor({ r, g, b }: { r: number; g: number; b: number }): string {
  return `#${[r, g, b].map(v => v.toString(16).padStart(2, '0')).join('')}`;
}

/**
 * Keep the theme in sync with the terminal while Mastra Code runs. Call it
 * once the UI has started, so the terminal's answers reach it. Terminals
 * that support DEC mode 2031 report light/dark switches (for example when
 * the OS appearance changes); on each report, preferences that follow the
 * terminal background ('auto', light/dark pairs, custom themes without `bg`)
 * are re-applied. The background is also re-checked when the window regains
 * focus, which covers terminals without mode 2031 (Zed, Terminal.app) once
 * you come back to them. Pinned preferences ('dark', 'light',
 * MASTRA_THEME=dark|light, custom themes with `bg`) are left alone.
 */
export function installThemeSync(state: Pick<TUIState, 'ui' | 'allToolComponents'>): ThemeSync {
  let disposed = false;
  let running: Promise<void> | undefined;
  let pending = false;
  let latestScheme: TerminalColorScheme | undefined;

  async function detect(scheme: TerminalColorScheme | undefined): Promise<ThemeDetectionResult | undefined> {
    const rgb = await state.ui.queryTerminalBackgroundColor({ timeoutMs: BACKGROUND_QUERY_TIMEOUT_MS });
    const detectedBgHex = rgb && toHexColor(rgb);
    if (detectedBgHex) return { mode: luminance(detectedBgHex) >= 0.5 ? 'light' : 'dark', detectedBgHex };
    return scheme ? { mode: scheme } : undefined;
  }

  async function syncOnce(scheme: TerminalColorScheme | undefined): Promise<void> {
    const pref = currentThemePreference();
    if (!isDetectionDependentPreference(pref)) return;
    const detection = await detect(scheme);
    // A /theme command during the query wins over this sync.
    if (!detection || disposed || currentThemePreference() !== pref) return;

    const before = { mode: getThemeMode(), bg: getContrastBg() };
    const result = await applyThemePreference(pref, { detect: async () => detection });
    if (result.stale || disposed) return;
    if (getThemeMode() !== before.mode || getContrastBg() !== before.bg) repaintTheme(state);
  }

  function resync(scheme?: TerminalColorScheme): Promise<void> {
    // Reports carry the terminal's current scheme, so the last one stays the best fallback.
    if (scheme) latestScheme = scheme;
    if (running) {
      // Terminals can send several reports in a burst; run once more after the current sync.
      pending = true;
      return running;
    }
    running = (async () => {
      do {
        pending = false;
        try {
          await syncOnce(latestScheme);
        } catch {
          // Keep the current theme if detection or a custom theme load fails.
        }
      } while (pending && !disposed);
    })().finally(() => {
      running = undefined;
    });
    return running;
  }

  const unsubscribe = state.ui.onTerminalColorSchemeChange(scheme => {
    void resync(scheme);
  });
  const removeFocusListener = state.ui.addInputListener(data => {
    if (data === FOCUS_IN) void resync();
    return data === FOCUS_IN || data === FOCUS_OUT ? { consume: true } : undefined;
  });
  state.ui.setTerminalColorSchemeNotifications(true);
  state.ui.terminal.write(FOCUS_REPORTING_ON);

  return {
    pause() {
      state.ui.terminal.write(FOCUS_REPORTING_OFF);
    },
    resume() {
      state.ui.terminal.write(FOCUS_REPORTING_ON);
      return resync();
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      state.ui.terminal.write(FOCUS_REPORTING_OFF);
      removeFocusListener();
      unsubscribe();
      state.ui.setTerminalColorSchemeNotifications(false);
    },
  };
}
