import { createContext, useContext } from 'react';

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
  },
};

export const ThemeContext = createContext<Theme>(themes.dark);

export function useTheme(): Theme {
  return useContext(ThemeContext);
}
