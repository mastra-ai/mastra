/**
 * Prompt editor ported from Mastra Code: a slim shaded panel with a coloured prompt glyph and a
 * wrapping autocomplete list. Voice, clipboard images, and mouse selection are not ported yet.
 */
import { Editor } from '@earendil-works/pi-tui';
import type { EditorTheme, SelectItem, TUI } from '@earendil-works/pi-tui';
import chalk from 'chalk';

import { displayModeColor, mastra, theme } from '../theme';
import { fadePanel } from './surface';
import { WrappingAutocompleteList } from './wrapping-autocomplete-list';

// Mirrors pi-tui's SLASH_COMMAND_SELECT_LIST_LAYOUT.
const SLASH_COMMAND_LIST_LAYOUT = { minPrimaryColumnWidth: 12, maxPrimaryColumnWidth: 32 };
const ANSI_STRIP_RE = /\x1b\[[0-9;]*m/g;
const PROMPT_WIDTH = 3;

function parseHex(hex: string): [number, number, number] {
  const h = hex.replace('#', '');
  return [parseInt(h.slice(0, 2), 16), parseInt(h.slice(2, 4), 16), parseInt(h.slice(4, 6), 16)];
}

export class CustomEditor extends Editor {
  /** Prompt glyph colour; defaults to the Mastra green. */
  getModeColor?: () => string | undefined;

  constructor(tui: TUI, editorTheme: EditorTheme) {
    super(tui, editorTheme, { paddingX: 0 });
    // pi-tui declares createAutocompleteList private, so it is replaced on the instance.
    (this as any).createAutocompleteList = (prefix: string, items: SelectItem[]) => {
      const internals = this as unknown as { autocompleteMaxVisible: number; theme: EditorTheme };
      return new WrappingAutocompleteList(
        items,
        internals.autocompleteMaxVisible,
        internals.theme.selectList,
        prefix.startsWith('/') ? SLASH_COMMAND_LIST_LAYOUT : undefined,
      );
    };
  }

  render(width: number): string[] {
    const text = this.getText().trimStart();
    const marker = (['/', '@', '!'] as const).find(c => text.startsWith(c));
    const [r, g, b] = parseHex(displayModeColor(this.getModeColor?.() || mastra.green));
    const prompt = chalk.bold.rgb(r, g, b)(marker ?? '→');

    // The `/`, `@`, or `!` marker is drawn as the prompt glyph, so hide it from the text while laying out.
    const state = (this as unknown as { state: { lines: string[]; cursorLine: number; cursorCol: number } }).state;
    const firstLine = state.lines[0] ?? '';
    const markerIndex = firstLine.search(/\S/);
    const hide = marker !== undefined && firstLine[markerIndex] === marker;
    const { cursorLine, cursorCol } = state;
    let editorLines: string[];
    if (hide) {
      state.lines[0] = firstLine.slice(0, markerIndex) + firstLine.slice(markerIndex + 1);
      if (cursorLine === 0 && cursorCol > markerIndex) state.cursorCol = cursorCol - 1;
      try {
        editorLines = super.render(width - PROMPT_WIDTH - 1);
      } finally {
        state.lines[0] = firstLine;
        state.cursorLine = cursorLine;
        state.cursorCol = cursorCol;
      }
    } else {
      editorLines = super.render(width - PROMPT_WIDTH - 1);
    }

    // Drop pi-tui's border rows; the row after the bottom border starts the suggestions.
    const contentLines: string[] = [];
    const scrollIndicators: string[] = [];
    let isTop = true;
    let suggestionsStart = -1;
    for (const line of editorLines) {
      const stripped = line.replace(ANSI_STRIP_RE, '');
      if (stripped.startsWith('─')) {
        if (isTop) isTop = false;
        else if (stripped.includes('↑') || stripped.includes('↓')) scrollIndicators.push(theme.fg('dim', stripped));
        else suggestionsStart = contentLines.length;
        continue;
      }
      contentLines.push(line);
    }
    const hasSuggestions = suggestionsStart > 0 && suggestionsStart < contentLines.length;

    const textOpen = `\x1b[38;2;${parseHex(theme.getTheme().text).join(';')}m`;
    const rows = contentLines.map((content, i) => {
      const line = `${textOpen}${content}\x1b[39m`;
      if (i === 0) return ` ${prompt} ${line}`;
      return hasSuggestions && i >= suggestionsStart ? ` ${line}` : `${' '.repeat(PROMPT_WIDTH)}${line}`;
    });
    if (hasSuggestions) rows.splice(suggestionsStart, 0, '');
    return [...fadePanel(rows, width, 1.5), ...scrollIndicators];
  }
}
