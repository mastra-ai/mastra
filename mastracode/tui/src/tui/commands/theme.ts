import { Container, Spacer } from '@earendil-works/pi-tui';
import type { SelectItem } from '@earendil-works/pi-tui';
import { loadSettings, saveSettings } from '@mastra/code-sdk/onboarding/settings';
import { BUNDLED_THEME_PAIRS } from '../bundled-themes.js';
import { MenuList, menuNote } from '../components/menu-list.js';
import { getThemesDir, listBundledThemes, listCustomThemes, loadCustomTheme } from '../custom-themes.js';
import { detectTerminalTheme } from '../detect-theme.js';
import type { ThemeDetectionResult } from '../detect-theme.js';
import { showModalOverlay } from '../overlay.js';
import type { TUIState } from '../state.js';
import { applyThemeMode, getThemeMode, theme } from '../theme.js';
import type { SlashCommandContext } from './types.js';

/**
 * Serialize theme applications. Auto detection awaits the terminal for up to
 * ~200ms, so overlapping requests (picker previews, restores) could otherwise
 * finish out of order and leave a stale theme applied. A request that loses to
 * a newer one returns `stale: true` without touching the theme.
 */
let applyRequestId = 0;

function parseThemePair(pref: string): { light: string; dark: string } | undefined {
  const [light, dark, ...rest] = pref.split('/');
  if (!light || !dark || rest.length > 0) return undefined;
  return { light, dark };
}

/** The preference this session runs on: its /theme choice, else MASTRA_THEME, else the saved one, else auto. */
export function activeThemePreference(state: Pick<TUIState, 'themePreference'>): string {
  return (
    state.themePreference ??
    (normalizeThemePreference(process.env.MASTRA_THEME ?? '') || loadSettings().preferences.theme || 'auto')
  );
}

export function normalizeThemePreference(pref: string): string {
  const lower = pref.toLowerCase();
  if (lower === 'auto' || lower === 'dark' || lower === 'light') return lower;
  const pair = BUNDLED_THEME_PAIRS.find(({ light, dark }) => `${light}/${dark}` === lower);
  return pair ? lower : pref;
}

type ThemeApplyResult = { applied: string; error?: string };

/**
 * Apply a stored theme preference: 'auto', 'dark', 'light', the name of a
 * custom theme file, or a light/dark pair like 'catppuccin-latte/catppuccin-mocha'
 * that follows the detected terminal appearance. Returns a human-readable
 * description of what was applied, or an error string for a broken/missing
 * custom theme (after falling back to auto-detection so the UI is never left
 * unstyled).
 */
export async function applyThemePreference(pref: string): Promise<ThemeApplyResult & { stale?: boolean }> {
  const detected = await detectForPreference(pref);
  if (detected.stale) return { applied: pref, stale: true };
  return applyThemePreferenceWithDetection(pref, detected.detection);
}

/** Detect the terminal when `pref` depends on it. Stale when a newer apply started meanwhile. */
async function detectForPreference(
  pref: string,
): Promise<{ stale: true } | { stale?: false; detection?: ThemeDetectionResult }> {
  const requestId = ++applyRequestId;
  const detection = isDetectionDependentPreference(pref) ? await detectTerminalTheme() : undefined;
  return requestId === applyRequestId ? { detection } : { stale: true };
}

/**
 * Apply `pref` with a terminal detection the caller already made, such as the
 * TUI's own background query. It runs synchronously and takes no request id,
 * so it applies right away and never cancels a /theme command still detecting.
 * `detection` is only read for preferences that depend on it.
 */
export function applyThemePreferenceWithDetection(
  pref: string,
  detection: ThemeDetectionResult | undefined,
): ThemeApplyResult {
  const detected = (): ThemeDetectionResult => {
    if (!detection) throw new Error(`Theme preference "${pref}" needs a terminal detection`);
    return detection;
  };
  if (pref === 'dark' || pref === 'light') {
    applyThemeMode(pref);
    return { applied: pref };
  }

  const pair = parseThemePair(pref);
  const themeName = pair ? (detected().mode === 'light' ? pair.light : pair.dark) : pref === 'auto' ? undefined : pref;

  if (themeName !== undefined) {
    const result = loadCustomTheme(themeName);
    if (result.ok) {
      const { appearance, colors, bg } = result.theme;
      if (bg) {
        applyThemeMode(appearance, undefined, colors, bg);
      } else {
        applyThemeMode(appearance, detected().detectedBgHex, colors);
      }
      return { applied: `${result.theme.name} (${pair ? detected().mode : appearance})` };
    }
    applyThemeMode(detected().mode, detected().detectedBgHex);
    return { applied: `auto (detected: ${detected().mode})`, error: result.error };
  }

  applyThemeMode(detected().mode, detected().detectedBgHex);
  return { applied: `auto (detected: ${detected().mode})` };
}

/**
 * Repaint everything with the new theme. Components cache rendered lines by
 * (text, width), which a theme switch doesn't change — invalidate() clears
 * those caches so already-rendered messages pick up the new colors. Tool rows
 * bake their colors into text at build time, so they also need a refresh().
 */
export function repaintTheme(state: Pick<TUIState, 'allToolComponents' | 'ui'>): void {
  for (const tool of state.allToolComponents) {
    tool.refresh?.();
  }
  state.ui.invalidate();
  state.ui.requestRender(true);
}

/**
 * Whether applying `pref` depends on the terminal background: true for
 * 'auto', light/dark pairs and custom themes without their own `bg`.
 * 'dark', 'light' and custom themes that set `bg` are pinned.
 */
export function isDetectionDependentPreference(pref: string): boolean {
  if (pref === 'dark' || pref === 'light') return false;
  if (pref === 'auto' || parseThemePair(pref)) return true;
  const result = loadCustomTheme(pref);
  return !result.ok || !result.theme.bg;
}

async function setThemePreference(ctx: SlashCommandContext, pref: string): Promise<boolean> {
  const detected = await detectForPreference(pref);
  if (detected.stale) return false;
  // Apply and save in one synchronous step, so a theme sync never sees the new theme with the old preference.
  const result = applyThemePreferenceWithDetection(pref, detected.detection);
  repaintTheme(ctx.state);
  if (result.error) {
    ctx.showError(`Could not load theme: ${result.error}`);
    return false;
  }
  ctx.state.themePreference = pref;
  try {
    const settings = loadSettings();
    settings.preferences.theme = pref;
    saveSettings(settings);
  } catch (err) {
    ctx.showError(`Theme applied but the preference could not be saved: ${err instanceof Error ? err.message : err}`);
    return true; // keep the applied theme
  }
  ctx.showInfo(`Theme set to ${result.applied}`);
  return true;
}

/** Interactive theme picker with live preview while navigating. */
async function showThemePicker(ctx: SlashCommandContext): Promise<void> {
  // Restore what's actually active on cancel, which may differ from the saved preference.
  const currentPref = activeThemePreference(ctx.state);
  const customNames = listCustomThemes();
  const bundledNames = listBundledThemes().filter(name => !customNames.includes(name));

  const builtins = [
    { value: 'auto', label: 'auto', description: 'Match the terminal background' },
    { value: 'dark', label: 'dark', description: 'Built-in dark theme' },
    { value: 'light', label: 'light', description: 'Built-in light theme' },
  ];
  const pairItems: SelectItem[] = BUNDLED_THEME_PAIRS.map(({ light, dark }) => {
    const value = `${light}/${dark}`;
    return {
      value,
      label: `${value}${value === currentPref ? theme.fg('accent', ' ●') : ''}`,
      description: 'follow terminal',
    };
  });
  const items: SelectItem[] = [
    ...builtins.map(b => ({
      value: b.value,
      label: `${b.label}${b.value === currentPref ? theme.fg('accent', ' ●') : ''}`,
      description: b.description,
    })),
    ...pairItems,
    ...bundledNames.map(name => ({
      value: name,
      label: `${name}${name === currentPref ? theme.fg('accent', ' ●') : ''}`,
      description: 'bundled',
    })),
    ...customNames.map(name => ({
      value: name,
      label: `${name}${name === currentPref ? theme.fg('accent', ' ●') : ''}`,
      description: 'custom theme',
    })),
  ];

  // Snapshot for restoring on cancel / failed preview. Stale results (a newer
  // apply raced ahead) skip the repaint — the winner already repainted.
  const preview = (pref: string) =>
    void applyThemePreference(pref).then(result => {
      if (!result.stale) repaintTheme(ctx.state);
    });
  const restore = () => preview(currentPref);

  await new Promise<void>(resolve => {
    const container = new Container();
    const selectList = new MenuList(items, Math.min(items.length, 12));

    ctx.state.themePickerOpen = true;
    const closeOverlay = () => {
      ctx.state.themePickerOpen = false;
      ctx.state.ui.hideOverlay();
      ctx.state.ui.requestRender();
    };

    // Live preview as the selection moves
    selectList.onSelectionChange = item => {
      preview(item.value);
    };

    selectList.onSelect = item => {
      closeOverlay();
      setThemePreference(ctx, item.value)
        .then(ok => {
          if (!ok) restore();
        })
        .catch((err: unknown) => {
          ctx.showError(`Could not set theme: ${err instanceof Error ? err.message : err}`);
          restore();
        })
        .finally(resolve);
    };

    selectList.onCancel = () => {
      closeOverlay();
      restore();
      ctx.state.ui.requestRender();
      resolve();
    };

    container.addChild(selectList);
    container.addChild(new Spacer(1));
    container.addChild(menuNote(`Custom themes: ${getThemesDir()}`));
    (container as Container & { handleInput: (data: string) => void }).handleInput = (data: string) =>
      selectList.handleInput(data);

    showModalOverlay(ctx.state.ui, container, { title: 'Theme' });
  });
}

/**
 * /theme — open the theme picker.
 * /theme list — list all available themes.
 * /theme <auto|dark|light|name|light/dark> — set the theme directly (name =
 * bundled theme or custom theme file in ~/.mastracode/themes/<name>.json; a
 * light/dark pair follows the detected terminal appearance).
 */
export async function handleThemeCommand(ctx: SlashCommandContext, args: string[]): Promise<void> {
  const arg = args[0];

  if (!arg) {
    await showThemePicker(ctx);
    return;
  }

  if (arg === 'status') {
    const mode = getThemeMode();
    const settings = loadSettings();
    const pref = settings.preferences.theme ?? 'auto';
    ctx.showInfo(`Theme: ${mode} (preference: ${pref})`);
    return;
  }

  if (arg === 'list') {
    const pref = loadSettings().preferences.theme ?? 'auto';
    const mark = (name: string) => (name === pref ? ' ●' : '');
    const customNames = listCustomThemes();
    const bundledNames = listBundledThemes().filter(name => !customNames.includes(name));
    const lines = [
      'Built-in: ' + ['auto', 'dark', 'light'].map(n => `${n}${mark(n)}`).join(', '),
      'Pairs: ' +
        BUNDLED_THEME_PAIRS.map(p => {
          const pair = `${p.light}/${p.dark}`;
          return `${pair}${mark(pair)}`;
        }).join(', '),
      'Bundled: ' + bundledNames.map(n => `${n}${mark(n)}`).join(', '),
      customNames.length
        ? 'Custom: ' + customNames.map(n => `${n}${mark(n)}`).join(', ')
        : `Custom: none (add .json files to ${getThemesDir()})`,
    ];
    ctx.showInfo(lines.join('\n'));
    return;
  }

  await setThemePreference(ctx, normalizeThemePreference(arg));
}
