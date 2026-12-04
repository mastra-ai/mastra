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
const BACKGROUND_POLL_TIMEOUT_MS = 1_000;
const BACKGROUND_POLL_INTERVAL_MS = 2_000;
// A terminal that misses this many answers in a row never answers OSC 11.
const MAX_MISSED_BACKGROUND_POLLS = 3;

export interface ThemeSync {
  /** Stop querying the terminal while the UI is stopped, so answers are not echoed to the shell. */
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
 * are re-applied. Terminals without mode 2031 (Zed, Terminal.app) get their
 * background polled instead. Pinned preferences ('dark', 'light',
 * MASTRA_THEME=dark|light, custom themes with `bg`) are left alone.
 */
export function installThemeSync(state: Pick<TUIState, 'ui' | 'allToolComponents'>): ThemeSync {
  let disposed = false;
  let paused = false;
  let running: Promise<void> | undefined;
  let pending = false;
  let latestScheme: TerminalColorScheme | undefined;
  let pollTimer: ReturnType<typeof setTimeout> | undefined;

  async function queryBackground(timeoutMs: number): Promise<string | undefined> {
    const rgb = await state.ui.queryTerminalBackgroundColor({ timeoutMs });
    return rgb && toHexColor(rgb);
  }

  async function detect(scheme: TerminalColorScheme | undefined): Promise<ThemeDetectionResult | undefined> {
    const detectedBgHex = await queryBackground(BACKGROUND_QUERY_TIMEOUT_MS);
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

  // The first poll has no previous background, so it re-checks the theme in
  // case the appearance changed since startup detection.
  function pollBackgroundAfterDelay(lastBg?: string, missedPolls = 0): void {
    pollTimer = setTimeout(async () => {
      if (paused) return pollBackgroundAfterDelay(lastBg, missedPolls);
      const bg = await queryBackground(BACKGROUND_POLL_TIMEOUT_MS);
      if (disposed) return;
      if (!bg) {
        if (missedPolls + 1 < MAX_MISSED_BACKGROUND_POLLS) pollBackgroundAfterDelay(lastBg, missedPolls + 1);
        return;
      }
      if (bg !== lastBg) await resync();
      if (!disposed) pollBackgroundAfterDelay(bg);
    }, BACKGROUND_POLL_INTERVAL_MS);
    pollTimer.unref?.();
  }

  async function pollBackgroundIfTerminalSendsNoReports(): Promise<void> {
    // Terminals that answer the color-scheme query also report its changes.
    if (await state.ui.queryTerminalColorScheme({ timeoutMs: BACKGROUND_QUERY_TIMEOUT_MS })) return;
    if (!disposed) pollBackgroundAfterDelay();
  }

  const unsubscribe = state.ui.onTerminalColorSchemeChange(scheme => {
    void resync(scheme);
  });
  state.ui.setTerminalColorSchemeNotifications(true);
  void pollBackgroundIfTerminalSendsNoReports();

  return {
    pause() {
      paused = true;
    },
    resume() {
      paused = false;
      return resync();
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      clearTimeout(pollTimer);
      unsubscribe();
      state.ui.setTerminalColorSchemeNotifications(false);
    },
  };
}
