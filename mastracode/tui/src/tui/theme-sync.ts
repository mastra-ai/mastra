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

export interface ThemeSync {
  /** Re-detect the terminal background and re-apply the theme preference if it follows it. */
  resync(scheme?: TerminalColorScheme): Promise<void>;
  dispose(): void;
}

function currentThemePreference(): string {
  return normalizeThemePreference(process.env.MASTRA_THEME ?? '') || loadSettings().preferences.theme || 'auto';
}

/**
 * Keep the theme in sync with the terminal while Mastra Code runs. Terminals
 * that support DEC mode 2031 report light/dark switches (for example when the
 * OS appearance changes); on each report, preferences that follow the terminal
 * background ('auto', light/dark pairs, custom themes without `bg`) are
 * re-applied. Pinned preferences ('dark', 'light', MASTRA_THEME=dark|light,
 * custom themes with `bg`) are left alone.
 */
export function installThemeSync(state: Pick<TUIState, 'ui' | 'allToolComponents'>): ThemeSync {
  let disposed = false;
  let running: Promise<void> | undefined;
  let pending = false;
  let latestScheme: TerminalColorScheme | undefined;

  async function detect(scheme: TerminalColorScheme | undefined): Promise<ThemeDetectionResult | undefined> {
    const rgb = await state.ui.queryTerminalBackgroundColor({ timeoutMs: BACKGROUND_QUERY_TIMEOUT_MS });
    if (rgb) {
      const toHexByte = (v: number) => v.toString(16).padStart(2, '0');
      const detectedBgHex = `#${toHexByte(rgb.r)}${toHexByte(rgb.g)}${toHexByte(rgb.b)}`;
      return { mode: luminance(detectedBgHex) >= 0.5 ? 'light' : 'dark', detectedBgHex };
    }
    return scheme ? { mode: scheme } : undefined;
  }

  async function syncOnce(scheme: TerminalColorScheme | undefined): Promise<void> {
    const pref = currentThemePreference();
    if (!isDetectionDependentPreference(pref)) return;
    const detection = await detect(scheme);
    if (!detection || disposed) return;

    const before = { mode: getThemeMode(), bg: getContrastBg() };
    const result = await applyThemePreference(pref, { detect: async () => detection });
    if (result.stale || disposed) return;
    if (getThemeMode() !== before.mode || getContrastBg() !== before.bg) repaintTheme(state);
  }

  function resync(scheme?: TerminalColorScheme): Promise<void> {
    latestScheme = scheme;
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
  state.ui.setTerminalColorSchemeNotifications(true);

  return {
    resync,
    dispose() {
      if (disposed) return;
      disposed = true;
      unsubscribe();
      state.ui.setTerminalColorSchemeNotifications(false);
    },
  };
}
