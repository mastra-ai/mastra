export type ThemeName = 'dark' | 'light';

export interface Theme {
  name: ThemeName;
  /** Painted behind the whole app; undefined keeps the terminal's own background. */
  background?: string;
  accent: string;
  border: string;
  borderMuted: string;
  text: string;
  secondary: string;
  muted: string;
  success: string;
  warning: string;
  error: string;
  highlight: string;
  userBackground: string;
  toolBackground: string;
  errorBackground: string;
  selectedBackground: string;
  /** Distinct series colors for charts and per-agent marks, in order. */
  palette: string[];
  /** Code colors, matching the Platform's editor and the Workstation Neovim profile. */
  syntax: { comment: string; string: string; literal: string; keyword: string; name: string; definition: string };
  /** Backgrounds behind added and removed lines in a diff. */
  added: string;
  removed: string;
}

// Adapted from Mastra Code's terminal palette (mastracode/tui/src/tui/theme.ts).
export const themes: Record<ThemeName, Theme> = {
  dark: {
    name: 'dark',
    accent: '#62f69d',
    border: '#3f3f46',
    borderMuted: '#27272a',
    text: '#fafafa',
    secondary: '#d9d9dc',
    muted: '#8c8c94',
    success: '#62f69d',
    warning: '#f59e0b',
    error: '#ef4444',
    highlight: '#c084fc',
    userBackground: '#0f172a',
    toolBackground: '#0d0d0d',
    errorBackground: '#291415',
    selectedBackground: '#262626',
    palette: ['#62f69d', '#c084fc', '#60a5fa', '#f472b6', '#fbbf24', '#2dd4bf', '#fb923c', '#a3e635'],
    syntax: {
      comment: '#8c8c94',
      string: '#89d298',
      literal: '#fec851',
      keyword: '#fa6865',
      name: '#7acce0',
      definition: '#629dff',
    },
    added: '#12261a',
    removed: '#2a1416',
  },
  light: {
    name: 'light',
    background: '#ffffff',
    accent: '#0d8020',
    border: '#d4d4d8',
    borderMuted: '#e4e4e7',
    text: '#18181b',
    secondary: '#38383e',
    muted: '#595961',
    success: '#0d8020',
    warning: '#b45309',
    error: '#dc2626',
    highlight: '#7c3aed',
    userBackground: '#f0fdf4',
    toolBackground: '#eaeaea',
    errorBackground: '#fef2f2',
    selectedBackground: '#e0e0e0',
    palette: ['#0d8020', '#7c3aed', '#2563eb', '#db2777', '#b45309', '#0f766e', '#c2410c', '#4d7c0f'],
    syntax: {
      comment: '#595961',
      string: '#016e30',
      literal: '#964d0c',
      keyword: '#d8122c',
      name: '#004e5c',
      definition: '#1368e9',
    },
    added: '#e3f5e8',
    removed: '#fde8e8',
  },
};
