/**
 * Custom editor that handles app-level keybindings for Mastra Code.
 */

import { readFileSync, statSync } from 'node:fs';
import { extname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CURSOR_MARKER, Editor, matchesKey, truncateToWidth, visibleWidth } from '@earendil-works/pi-tui';
import type { EditorTheme, SelectItem, TUI } from '@earendil-works/pi-tui';
import { getClipboardImage, getClipboardText } from '@mastra/code-sdk/clipboard/index';
import type { ClipboardImage } from '@mastra/code-sdk/clipboard/index';
import chalk from 'chalk';
import { markHoveredRows } from '../mouse/hover-marker.js';
import {
  before,
  highlightColumns,
  InputSelection,
  rangeFits,
  removeRange,
  textInRange,
} from '../mouse/input-selection.js';
import type { TextPosition, TextRange } from '../mouse/input-selection.js';
import { editorInternals } from '../mouse/pi-tui-internals.js';
import type { EditorVisualLine } from '../mouse/pi-tui-internals.js';
import { displayModeColor, mastra, theme } from '../theme.js';
import { fadePanel } from './surface.js';
import { WrappingAutocompleteList } from './wrapping-autocomplete-list.js';

// Mirrors pi-tui's SLASH_COMMAND_SELECT_LIST_LAYOUT so slash-command rows keep
// the same primary-column sizing as the upstream SelectList.
const SLASH_COMMAND_LIST_LAYOUT = {
  minPrimaryColumnWidth: 12,
  maxPrimaryColumnWidth: 32,
};

const PASTE_START = '\x1b[200~';
const PASTE_END = '\x1b[201~';
const IMAGE_MIME_TYPES_BY_EXTENSION: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.bmp': 'image/bmp',
  '.tif': 'image/tiff',
  '.tiff': 'image/tiff',
  '.heic': 'image/heic',
  '.heif': 'image/heif',
};

/**
 * Push-to-talk voice input interface the editor drives. Implemented by
 * VoiceController. Terminals do not emit key-up events, so a held space is
 * inferred from auto-repeat: a burst of rapid repeated spaces means the key is
 * held (start recording); recording stops once those repeats stop arriving.
 */
export interface VoiceInputHook {
  isEnabled(): boolean;
  isRecording(): boolean;
  startRecording(): void;
  stopRecording(): void | Promise<void>;
}

// A held key repeats only after the OS key-repeat delay (~500ms on macOS),
// then steadily (~80ms cadence). A space tap counts toward "held" only when it
// follows the previous space within this window.
const SPACE_REPEAT_MAX_GAP_MS = 180;
// Number of rapid consecutive spaces that confirm the key is held rather than
// being tapped. The literal spaces typed before this point are removed.
const SPACE_HOLD_REPEAT_THRESHOLD = 3;
// While recording, the space is considered released once no repeat arrives for
// this long (comfortably above the ~80ms repeat cadence).
const SPACE_RELEASE_IDLE_MS = 250;

/** Typed characters or a bracketed paste (not keys like Enter, arrows or shortcuts). */
function isTextInput(data: string): boolean {
  return (
    data.startsWith('\x1b[200~') ||
    (data.length > 0 && !data.startsWith('\x1b') && [...data].every(ch => ch >= ' ' && ch !== '\x7f'))
  );
}

const EDITING_KEYS = [
  'left',
  'right',
  'up',
  'down',
  'home',
  'end',
  'backspace',
  'delete',
  'ctrl+left',
  'ctrl+right',
  'alt+left',
  'alt+right',
  'ctrl+backspace',
  'alt+backspace',
  'alt+delete',
] as const;

// Presses this close together, on the same cell, count as a double or triple click.
const MULTI_CLICK_MS = 500;

/** Shift+movement keys that select text, with the plain movement they extend. */
const SELECT_KEYS: [
  key: Parameters<typeof matchesKey>[1],
  move: (editor: ReturnType<typeof editorInternals>) => void,
][] = [
  ['shift+left', e => e.moveCursor(0, -1)],
  ['shift+right', e => e.moveCursor(0, 1)],
  // At the top or bottom row, go to the start or end instead of browsing prompt history.
  ['shift+up', e => (e.isOnFirstVisualLine() ? e.moveToLineStart() : e.moveCursor(-1, 0))],
  ['shift+down', e => (e.isOnLastVisualLine() ? e.moveToLineEnd() : e.moveCursor(1, 0))],
  ['shift+home', e => e.moveToLineStart()],
  ['shift+end', e => e.moveToLineEnd()],
  ['shift+alt+left', e => e.moveWordBackwards()],
  ['shift+ctrl+left', e => e.moveWordBackwards()],
  ['shift+alt+right', e => e.moveWordForwards()],
  ['shift+ctrl+right', e => e.moveWordForwards()],
];

/** Text input or a key that moves through or deletes text — anything that means "working in the input box". */
function isEditingInput(data: string): boolean {
  return isTextInput(data) || [...EDITING_KEYS, ...SELECT_KEYS.map(([key]) => key)].some(key => matchesKey(data, key));
}

export type AppAction =
  | 'clear'
  | 'exit'
  | 'suspend'
  | 'undo'
  | 'toggleThinking'
  | 'expandTools'
  | 'openBackgroundActivityCenter'
  | 'clearFinishedBackgroundActivities'
  | 'followUp'
  | 'queueFollowUp'
  | 'cycleMode'
  | 'toggleYolo'
  | 'editInput';

// Pre-compiled constant (avoid re-creation per render)
const ANSI_STRIP_RE = /\x1b\[[0-9;]*m/g;
function parseHex(hex: string): [number, number, number] {
  const h = hex.replace('#', '');
  return [parseInt(h.slice(0, 2), 16), parseInt(h.slice(2, 4), 16), parseInt(h.slice(4, 6), 16)];
}

// Vertical bar glyphs ordered low→high; cycled to animate a soundwave cell.
const VOICE_WAVE_BARS = ['▁', '▂', '▃', '▄', '▅', '▆', '▇', '█'] as const;

/** Where the last render drew the text, for mapping mouse positions back to text positions. */
interface InputLayout {
  /** Lines as they were laid out (a hidden `/`, `@` or `!` prompt marker removed). */
  lines: string[];
  visualLines: EditorVisualLine[];
  scrollOffset: number;
  /** Index of the hidden prompt marker in line 0, or -1. */
  hiddenMarkerIndex: number;
  /** Render row of the first visible text row. */
  firstRow: number;
  /** Number of visible text rows. */
  rowCount: number;
  /** 0-based screen column where text starts. */
  firstCol: number;
}

export class CustomEditor extends Editor {
  private actionHandlers: Map<AppAction, () => unknown> = new Map();

  public onCtrlD?: () => void;
  public escapeEnabled = true;
  public onImagePaste?: (image: ClipboardImage) => void;
  public getModeColor?: () => string | undefined;
  public requestRender?: () => void;
  private pendingBracketedPaste: string | null = null;

  /**
   * Push-to-talk voice hook. When set and enabled, holding the space bar starts
   * recording; releasing it (auto-repeat stops) transcribes and inserts at the
   * cursor.
   */
  public voiceInput?: VoiceInputHook;
  // Timestamp of the previous space key event, used to measure repeat cadence.
  private lastSpaceAt = 0;
  // Count of consecutive rapid spaces seen so far (the current repeat burst).
  private spaceRepeatCount = 0;
  // Whether a held-space recording session is currently active.
  private voiceRecordingActive = false;
  // Fires when space auto-repeat stops, signalling the key was released.
  private spaceReleaseTimer: ReturnType<typeof setTimeout> | null = null;

  // Whether the "listening" prompt animation is active (recording in progress).
  private voiceListening = false;
  // Drives the listening pulse so the prompt indicator animates while recording.
  private voiceListenTimer: ReturnType<typeof setInterval> | null = null;
  private voiceListenPhase = 0;
  // The dictated run currently rendered greyed-out. Cleared once the user edits,
  // so dictated text reads as "not written by us" until accepted.
  private voiceTranscriptText = '';
  // Text surrounding the dictated run, captured at the cursor position where
  // dictation began. Lets live replacements rebuild the input in place instead
  // of always appending to the end.
  private voicePrefix = '';
  private voiceSuffix = '';
  // True while a dictation session owns the trailing run. Set when listening
  // starts, cleared on a real user keystroke so late async transcripts that
  // arrive after the user resumed typing are ignored rather than re-appended.
  private voiceDictationActive = false;

  // Layout of the last render, used to map mouse clicks onto autocomplete rows.
  // Row indexes are into the array returned by render().
  private lastCursorRow = -1;
  private lastRenderedRowCount = 0;
  private lastAutocompleteStartRow = -1;
  /** True while the input holds an answer to a question: Enter submits it as typed, without completing it. */
  answersQuestion?: () => boolean;
  /** Autocomplete list row under the mouse pointer, so hover follows the pointer when the list scrolls. */
  private hoveredAutocompleteRow: number | undefined;
  private inputLayout: InputLayout | undefined;
  private readonly selection = new InputSelection();
  /** Screen row of the first visible text row, captured when a mouse-mode press starts a drag. */
  private dragFirstScreenRow: number | undefined;
  /** The last press, to recognise double and triple clicks. */
  private lastPress: { time: number; row: number; col: number; count: number } | undefined;
  /** After a double or triple click, the word or line it selected; dragging extends by whole words or lines. */
  private selectionUnit: { kind: 'word' | 'line'; range: TextRange } | undefined;

  private _cachedModeColorHex?: string;
  private _cachedColorFn?: (s: string) => string;
  /** Predicted next message, shown dimmed while the input is empty. */
  private promptSuggestion: string | undefined;

  private requestEditorRender(): void {
    if (this.requestRender) {
      this.requestRender();
      return;
    }
    this.tui.requestRender();
  }

  constructor(tui: TUI, theme: EditorTheme) {
    super(tui, theme);
    (this as any).getBestAutocompleteMatchIndex = (items: Array<{ value: string }>, prefix: string): number => {
      if (!prefix) {
        return -1;
      }

      const normalizeSlashCommandValue = (value: string) => value.replace(/^\/+/, '');
      const shouldNormalizeSlashCommand = prefix.startsWith('/');
      const normalizedPrefix = shouldNormalizeSlashCommand ? normalizeSlashCommandValue(prefix) : prefix;

      let firstPrefixIndex = -1;
      for (let i = 0; i < items.length; i++) {
        const value = items[i]?.value ?? '';
        const comparableValue = shouldNormalizeSlashCommand ? normalizeSlashCommandValue(value) : value;

        if (comparableValue === normalizedPrefix) {
          return i;
        }

        if (firstPrefixIndex === -1 && comparableValue.startsWith(normalizedPrefix)) {
          firstPrefixIndex = i;
        }
      }

      return firstPrefixIndex;
    };

    // Override pi-tui's private `createAutocompleteList` so the slash-command /
    // autocomplete dropdown uses WrappingAutocompleteList. This wraps long
    // command/skill descriptions across multiple rows instead of truncating
    // them on a single line. Wired here (rather than as a class method) because
    // the base declares it `private`, so a normal override would be a type clash.
    (this as any).createAutocompleteList = (prefix: string, items: SelectItem[]) => {
      const layout = prefix.startsWith('/') ? SLASH_COMMAND_LIST_LAYOUT : undefined;
      const internals = this as unknown as { autocompleteMaxVisible: number; theme: EditorTheme };
      return new WrappingAutocompleteList(items, internals.autocompleteMaxVisible, internals.theme.selectList, layout);
    };
  }

  onAction(action: AppAction, handler: () => unknown): void {
    this.actionHandlers.set(action, handler);
  }

  /**
   * Shows a predicted next message dimmed in the empty input; Tab fills it in. Typing anything
   * dismisses it. Pass `undefined` to remove it. Only the first line of `text` is shown.
   */
  setPromptSuggestion(text: string | undefined): void {
    const next = text?.split('\n', 1)[0]?.trim() || undefined;
    if (next === this.promptSuggestion) return;
    this.promptSuggestion = next;
    this.requestEditorRender();
  }

  getPromptSuggestion(): string | undefined {
    return this.promptSuggestion;
  }

  /** Fills the input with the shown suggestion. Returns false when none is shown. */
  private acceptPromptSuggestion(): boolean {
    const suggestion = this.shownPromptSuggestion();
    if (!suggestion) return false;
    this.promptSuggestion = undefined;
    this.setText(suggestion);
    this.requestEditorRender();
    return true;
  }

  private shownPromptSuggestion(): string | undefined {
    if (!this.promptSuggestion || this.getText().length > 0) return undefined;
    if (this.voiceListening || this.isShowingAutocomplete()) return undefined;
    return this.promptSuggestion;
  }

  /**
   * The empty input's row with the suggestion in place of the blank: the cursor highlights its
   * first character, the rest is dimmed and cut to the row with an ellipsis.
   */
  private renderPromptSuggestionRow(
    emptyRow: string,
    suggestion: string,
    paddingX: number,
    innerWidth: number,
    dimOpen: string,
    textOpen: string,
  ): string {
    const text = truncateToWidth(suggestion, innerWidth, '…');
    const first = [...new Intl.Segmenter(undefined, { granularity: 'grapheme' }).segment(text)][0]?.segment ?? '';
    const marker = emptyRow.includes(CURSOR_MARKER) ? CURSOR_MARKER : '';
    const fill = ' '.repeat(Math.max(0, innerWidth - visibleWidth(text)));
    const pad = ' '.repeat(paddingX);
    // Reverse video off (27) rather than a full reset, so the dim color and panel shade carry on.
    return `${pad}${marker}${dimOpen}\x1b[7m${first}\x1b[27m${text.slice(first.length)}${textOpen}${fill}${pad}`;
  }

  render(width: number): string[] {
    // Typing, pasting or recalling history dismisses the suggestion for good, even if the input is
    // emptied again.
    if (this.promptSuggestion && this.getText().length > 0) this.promptSuggestion = undefined;
    const text = this.getText().trimStart();
    const isSlash = text.startsWith('/');
    const isAt = text.startsWith('@');
    const isBang = text.startsWith('!');
    const color = displayModeColor(this.getModeColor?.() || mastra.green);
    const promptChar = isSlash ? '/' : isAt ? '@' : isBang ? '!' : '→';

    // Cache colorFn and prompt — only recreate when color changes
    if (this._cachedModeColorHex !== color) {
      this._cachedModeColorHex = color;
      this._cachedColorFn = chalk.hex(color);
    }
    const colorFn = this._cachedColorFn!;
    const b = colorFn;
    const [r, g, bValue] = parseHex(color);
    let prompt: string;
    if (this.voiceListening) {
      // Animated single-cell soundwave: a vertical bar that rises and falls like
      // an equalizer, so the prompt reads as a live waveform while recording.
      const wave = (Math.sin(this.voiceListenPhase * 0.6) + 1) / 2; // 0..1
      const bar = VOICE_WAVE_BARS[Math.round(wave * (VOICE_WAVE_BARS.length - 1))]!;
      // Pulse the wave using the current mode color so it matches the prompt.
      const brightness = 0.5 + wave * 0.5;
      prompt = chalk.bold.rgb(
        Math.round(r * brightness),
        Math.round(g * brightness),
        Math.round(bValue * brightness),
      )(bar);
    } else {
      prompt = chalk.bold.rgb(r, g, bValue)(promptChar);
    }

    // Slim panel: " → content " on a shaded background, framed by half blocks (no border).
    // Left: " → " (3), right padding (1) = 4 chars total
    const promptWidth = 3;
    const contentWidth = width - 4;
    // Slash, mention and shell markers are rendered in the prompt chrome, so remove them
    // from the editor's layout state before wrapping and restore the state after.
    const editorState = (
      this as unknown as {
        state: { lines: string[]; cursorLine: number; cursorCol: number };
      }
    ).state;
    const decorativePrompt = isSlash ? '/' : isAt ? '@' : isBang ? '!' : undefined;
    const firstLine = editorState.lines[0];
    const markerIndex = firstLine?.search(/\S/) ?? -1;
    const shouldHideDecorativePrompt =
      decorativePrompt !== undefined && firstLine !== undefined && firstLine[markerIndex] === decorativePrompt;
    const cursorLine = editorState.cursorLine;
    const cursorCol = editorState.cursorCol;
    const cursorOnDecorativePrompt = shouldHideDecorativePrompt && cursorLine === 0 && cursorCol === markerIndex;
    if (cursorOnDecorativePrompt && !this.voiceListening) {
      prompt = `\x1b[7m${prompt}\x1b[0m`;
    }
    let editorLines: string[];
    let layout: Pick<InputLayout, 'lines' | 'visualLines' | 'scrollOffset'>;
    if (shouldHideDecorativePrompt) {
      editorState.lines[0] = firstLine.slice(0, markerIndex) + firstLine.slice(markerIndex + 1);
      if (cursorOnDecorativePrompt) {
        editorState.cursorLine = -1;
      } else if (editorState.cursorLine === 0 && cursorCol > markerIndex) {
        editorState.cursorCol = cursorCol - 1;
      }
      try {
        editorLines = super.render(contentWidth);
        layout = this.captureLayout();
      } finally {
        editorState.lines[0] = firstLine;
        editorState.cursorLine = cursorLine;
        editorState.cursorCol = cursorCol;
      }
    } else {
      editorLines = super.render(contentWidth);
      layout = this.captureLayout();
    }

    // Extract content lines (skip editor's invisible borders)
    const contentLines: string[] = [];
    const scrollIndicators: string[] = [];
    let isTop = true;
    // Lines after the bottom border are the autocomplete suggestions.
    let suggestionsStart = -1;
    for (const line of editorLines) {
      const stripped = line.replace(ANSI_STRIP_RE, '');
      if (stripped.length > 0 && stripped[0] === '─') {
        if (isTop) {
          isTop = false;
          continue;
        }
        if (stripped.includes('↑') || stripped.includes('↓')) {
          scrollIndicators.push(b(stripped));
          continue;
        }
        suggestionsStart = contentLines.length;
        continue;
      }
      contentLines.push(line);
    }
    const hasSuggestions = suggestionsStart > 0 && suggestionsStart < contentLines.length;

    const autocompleteList = this.visibleAutocompleteList();
    const paddingX = Math.min(this.getPaddingX(), Math.max(0, Math.floor((contentWidth - 1) / 2)));
    this.inputLayout = {
      ...layout,
      hiddenMarkerIndex: shouldHideDecorativePrompt ? markerIndex : -1,
      // fadePanel adds one edge row above the content.
      firstRow: 1,
      rowCount: contentLines.length - (autocompleteList?.renderedRowCount ?? 0),
      firstCol: promptWidth + paddingX,
    };
    this.highlightSelection(contentLines, paddingX);

    const result: string[] = [];
    const textColorOpen = `\x1b[38;2;${parseHex(theme.getTheme().text).join(';')}m`;
    const textColorClose = '\x1b[39m';

    // How many trailing characters are dictated and should render greyed-out.
    const fullText = this.getText();
    let greyRemaining =
      this.voiceTranscriptText.length > 0 && fullText.endsWith(this.voiceTranscriptText)
        ? // Count code points to match greyifyTrailing, which consumes per code point.
          [...this.voiceTranscriptText].length
        : 0;
    const greyOpen = `\x1b[38;2;${parseHex(theme.getTheme().muted).join(';')}m`;

    const suggestion = this.shownPromptSuggestion();
    const suggestionWidth = contentWidth - paddingX * 2;
    if (suggestion && suggestionWidth > 0 && contentLines.length > 0) {
      contentLines[0] = this.renderPromptSuggestionRow(
        contentLines[0]!,
        suggestion,
        paddingX,
        suggestionWidth,
        greyOpen,
        textColorOpen,
      );
    }

    for (let i = contentLines.length - 1; i >= 0; i--) {
      if (greyRemaining > 0) {
        const { line, consumed } = this.greyifyTrailing(contentLines[i]!, greyRemaining, greyOpen, textColorOpen);
        contentLines[i] = line;
        greyRemaining -= consumed;
      }
    }

    // Suggestions use the menus' columns (cursor under the prompt glyph), one blank row below the input.
    const rows = contentLines.map((content, i) => {
      const line = `${textColorOpen}${content}${textColorClose}`;
      if (i === 0) return ` ${prompt} ${line}`;
      return hasSuggestions && i >= suggestionsStart ? ` ${line}` : `${' '.repeat(promptWidth)}${line}`;
    });
    if (hasSuggestions) rows.splice(suggestionsStart, 0, '');
    // The shade fades to the terminal background on the right, starting a little darker than the
    // sent-message panel (step 2).
    result.push(...fadePanel(rows, width, 1.5));

    // Scroll indicators below the panel
    for (const ind of scrollIndicators) {
      result.push(ind);
    }

    // fadePanel adds one edge row above the content; autocomplete rows trail the content.
    this.lastAutocompleteStartRow = autocompleteList ? 1 + rows.length - autocompleteList.renderedRowCount : -1;
    this.lastCursorRow = result.findIndex(line => line.includes(CURSOR_MARKER));
    this.lastRenderedRowCount = result.length;

    if (!autocompleteList) this.hoveredAutocompleteRow = undefined;
    const hoveredIndex =
      this.hoveredAutocompleteRow === undefined
        ? undefined
        : autocompleteList?.itemIndexAtRow(this.hoveredAutocompleteRow);
    const hoveredRows = hoveredIndex === undefined ? undefined : autocompleteList?.rowsOfItem(hoveredIndex);
    if (hoveredRows)
      return markHoveredRows(result, this.lastAutocompleteStartRow + hoveredRows.first, hoveredRows.count);
    return result;
  }

  private visibleAutocompleteList(): WrappingAutocompleteList | undefined {
    const list = (this as unknown as { autocompleteList?: unknown }).autocompleteList;
    return this.isShowingAutocomplete() && list instanceof WrappingAutocompleteList ? list : undefined;
  }

  /**
   * Resolves the autocomplete row `rowsFromCursor` rows below the hardware
   * cursor (negative = above). A click applies that suggestion exactly as Tab
   * would; a hover only marks it. Returns true when something changed.
   */
  pointAutocompleteRow(rowsFromCursor: number, action: 'click' | 'hover'): boolean {
    const list = this.visibleAutocompleteList();
    if (!list || this.lastCursorRow < 0 || this.lastAutocompleteStartRow < 0) return false;
    const listRow = this.lastCursorRow + rowsFromCursor - this.lastAutocompleteStartRow;
    const index = list.itemIndexAtRow(listRow);
    if (action === 'hover') {
      const next = index === undefined ? undefined : listRow;
      if (next === this.hoveredAutocompleteRow) return false;
      this.hoveredAutocompleteRow = next;
      return true;
    }
    if (index === undefined) return false;
    list.setSelectedIndex(index);
    this.handleInput('\t');
    return true;
  }

  clearAutocompleteHover(): boolean {
    if (this.hoveredAutocompleteRow === undefined) return false;
    this.hoveredAutocompleteRow = undefined;
    return true;
  }

  private captureLayout(): Pick<InputLayout, 'lines' | 'visualLines' | 'scrollOffset'> {
    const internals = editorInternals(this);
    return {
      lines: [...internals.state.lines],
      visualLines: internals.buildVisualLineMap(internals.lastWidth),
      scrollOffset: internals.scrollOffset,
    };
  }

  /**
   * Text position under the given row of visible text (0 = first visible row)
   * and 1-based screen column, or undefined outside the text. With `clamp`,
   * rows above/below the text resolve to its start/end, as a drag needs.
   * With `cell`, the position is the start of the character under the pointer
   * rather than the nearest gap between characters.
   */
  private positionAt(textRow: number, screenCol: number, clamp = false, cell = false): TextPosition | undefined {
    const layout = this.inputLayout;
    if (!layout || layout.rowCount <= 0) return undefined;
    let row = textRow;
    let x = screenCol - 1 - layout.firstCol;
    if (row < 0 || row >= layout.rowCount) {
      if (!clamp) return undefined;
      row = row < 0 ? 0 : layout.rowCount - 1;
      x = textRow < 0 ? -1 : Number.MAX_SAFE_INTEGER;
    }
    const index = layout.scrollOffset + row;
    const visual = layout.visualLines[index];
    if (!visual) return undefined;
    const line = layout.lines[visual.logicalLine] ?? '';
    const endCol = visual.startCol + visual.length;
    let col = visual.startCol;
    let width = 0;
    // Paste markers segment as one unit, so a click never lands inside one.
    for (const { segment } of editorInternals(this).segment(line.slice(visual.startCol, endCol), 'grapheme')) {
      const segmentWidth = visibleWidth(segment);
      if (x < width + (cell ? segmentWidth : segmentWidth / 2)) break;
      width += segmentWidth;
      col += segment.length;
    }
    // A wrapped row's end is the next row's start; keep the cursor on the row that was clicked.
    const wrapsOnward = layout.visualLines[index + 1]?.logicalLine === visual.logicalLine;
    if (wrapsOnward && col >= endCol && visual.length > 0) col = endCol - 1;
    // A narrow box can split a paste marker across rows, and the clamp above can land inside an
    // emoji, so snap into whole segments of the full line the way pi-tui does for ↑/↓.
    for (const { segment, index } of editorInternals(this).segment(line, 'grapheme')) {
      if (index >= col) break;
      if (col < index + segment.length) {
        col = index;
        break;
      }
    }
    // Positions after a hidden prompt marker are one further right in the real text.
    if (visual.logicalLine === 0 && layout.hiddenMarkerIndex >= 0 && col >= layout.hiddenMarkerIndex) col += 1;
    return { line: visual.logicalLine, col };
  }

  private moveCursorTo(position: TextPosition): void {
    const internals = editorInternals(this);
    internals.state.cursorLine = position.line;
    internals.setCursorCol(position.col);
    internals.lastAction = null;
  }

  /**
   * Mouse mode: a left press at `screenRow`/`screenCol` (1-based) while the
   * terminal reports the hardware cursor on `cursorRow`. On text it places the
   * cursor there and starts a selection ('text'); elsewhere in the input box
   * it does nothing ('box'); 'outside' means the press missed the input box.
   */
  pointerPress(cursorRow: number, screenRow: number, screenCol: number): 'text' | 'box' | 'outside' {
    const layout = this.inputLayout;
    if (!layout || this.lastCursorRow < 0) return 'outside';
    const topScreenRow = cursorRow - this.lastCursorRow;
    if (screenRow < topScreenRow || screenRow >= topScreenRow + this.lastRenderedRowCount) return 'outside';
    const firstScreenRow = topScreenRow + layout.firstRow;
    const position = this.positionAt(screenRow - firstScreenRow, screenCol);
    if (!position) return 'box';
    this.dragFirstScreenRow = firstScreenRow;

    const now = Date.now();
    const last = this.lastPress;
    const repeat = last && now - last.time < MULTI_CLICK_MS && last.row === screenRow && last.col === screenCol;
    const count = repeat ? (last.count % 3) + 1 : 1;
    this.lastPress = { time: now, row: screenRow, col: screenCol, count };
    this.selectionUnit = undefined;

    if (count === 1) {
      this.selection.start(position);
      this.moveCursorTo(position);
      return 'text';
    }
    const kind = count === 2 ? 'word' : 'line';
    const range = this.unitRangeAt(kind, this.positionAt(screenRow - firstScreenRow, screenCol, false, true)!);
    this.selectionUnit = { kind, range };
    this.selection.set(range.start, range.end);
    this.moveCursorTo(range.end);
    return 'text';
  }

  /**
   * The word (a run of letters, of spaces, or one other character; a paste marker counts as one)
   * or logical line containing the character at `position`.
   */
  private unitRangeAt(kind: 'word' | 'line', position: TextPosition): TextRange {
    const line = editorInternals(this).state.lines[position.line] ?? '';
    if (kind === 'line')
      return { start: { line: position.line, col: 0 }, end: { line: position.line, col: line.length } };
    let found: { segment: string; index: number } | undefined;
    for (const segment of editorInternals(this).segment(line, 'word')) {
      found = segment;
      if (position.col < segment.index + segment.segment.length) break;
    }
    if (!found) return { start: position, end: position };
    return {
      start: { line: position.line, col: found.index },
      end: { line: position.line, col: found.index + found.segment.length },
    };
  }

  /** Mouse mode: drag after pointerPress; extends the selection to the pointer. */
  pointerDrag(screenRow: number, screenCol: number): boolean {
    if (this.dragFirstScreenRow === undefined) return false;
    // A press that moves is a drag, not a click, so it can't start a double click.
    if (this.lastPress && (this.lastPress.row !== screenRow || this.lastPress.col !== screenCol))
      this.lastPress = undefined;
    const unit = this.selectionUnit;
    const position = this.positionAt(screenRow - this.dragFirstScreenRow, screenCol, true, unit !== undefined);
    if (!position) return false;
    if (!unit) {
      this.selection.extend(position);
      this.moveCursorTo(position);
      return true;
    }
    // After a double or triple click, grow by whole words or lines, keeping the first one selected.
    const range = this.unitRangeAt(unit.kind, position);
    const backwards = before(range.start, unit.range.start);
    const head = backwards ? range.start : before(unit.range.end, range.end) ? range.end : unit.range.end;
    this.selection.set(backwards ? unit.range.end : unit.range.start, head);
    this.moveCursorTo(head);
    return true;
  }

  /** Mouse mode: release after pointerPress. Returns the selected text (paste markers expanded), if any. */
  pointerRelease(screenRow: number, screenCol: number): string | undefined {
    this.pointerDrag(screenRow, screenCol);
    this.dragFirstScreenRow = undefined;
    const range = this.selection.range();
    if (!range) {
      this.selection.clear();
      return undefined;
    }
    const internals = editorInternals(this);
    return internals.expandPasteMarkers(textInRange(internals.state.lines, range));
  }

  clearInputSelection(): void {
    this.dragFirstScreenRow = undefined;
    this.selectionUnit = undefined;
    this.selection.clear();
  }

  /**
   * Shift+arrow, Shift+Home/End and Shift+Alt/Ctrl+arrow: moves the cursor like the plain key and
   * selects from where the selection started (or the cursor) to the new position. Returns false for other keys.
   */
  private handleSelectKey(data: string): boolean {
    const move = SELECT_KEYS.find(([key]) => matchesKey(data, key))?.[1];
    if (!move || this.isShowingAutocomplete()) return false;
    const internals = editorInternals(this);
    const anchor = this.selection.anchorPosition() ?? {
      line: internals.state.cursorLine,
      col: internals.state.cursorCol,
    };
    move(internals);
    internals.lastAction = null;
    this.dragFirstScreenRow = undefined;
    this.selectionUnit = undefined;
    this.selection.set(anchor, { line: internals.state.cursorLine, col: internals.state.cursorCol });
    return true;
  }

  private highlightSelection(contentLines: string[], paddingX: number): void {
    const range = this.selection.range();
    const layout = this.inputLayout;
    if (!range || !layout) return;
    if (!rangeFits(editorInternals(this).state.lines, range)) {
      this.selection.clear();
      return;
    }
    // Into laid-out coordinates (a hidden prompt marker shifts line 0 left by one).
    const toLayout = ({ line, col }: TextPosition): TextPosition =>
      line === 0 && layout.hiddenMarkerIndex >= 0 && col > layout.hiddenMarkerIndex
        ? { line, col: col - 1 }
        : { line, col };
    const start = toLayout(range.start);
    const end = toLayout(range.end);
    for (let row = 0; row < layout.rowCount; row++) {
      const visual = layout.visualLines[layout.scrollOffset + row];
      if (!visual || visual.logicalLine < start.line || visual.logicalLine > end.line) continue;
      const rowEnd = visual.startCol + visual.length;
      const from = visual.logicalLine === start.line ? Math.max(start.col, visual.startCol) : visual.startCol;
      const to = visual.logicalLine === end.line ? Math.min(end.col, rowEnd) : rowEnd;
      if (to <= from) continue;
      const line = layout.lines[visual.logicalLine] ?? '';
      const startCol = paddingX + visibleWidth(line.slice(visual.startCol, from));
      const endCol = paddingX + visibleWidth(line.slice(visual.startCol, to));
      contentLines[row] = highlightColumns(contentLines[row]!, startCol, endCol);
    }
  }

  /** Removes the selected text as one undoable edit. */
  private deleteSelection(): void {
    const range = this.selection.range();
    this.selection.clear();
    if (!range) return;
    const internals = editorInternals(this);
    if (!rangeFits(internals.state.lines, range)) return;
    internals.pushUndoSnapshot();
    internals.state.lines = removeRange(internals.state.lines, range);
    this.moveCursorTo(range.start);
    internals.onChange?.(this.getText());
  }

  /**
   * Keys while a mouse selection exists. Backspace/Delete remove it, text or a
   * paste replaces it, and any other key clears it and keeps its usual effect. Returns true when the key
   * is fully handled.
   */
  private handleSelectionInput(data: string): boolean {
    if (matchesKey(data, 'backspace') || matchesKey(data, 'delete')) {
      this.deleteSelection();
      return true;
    }
    if (isTextInput(data)) {
      this.deleteSelection();
      return false;
    }
    this.selection.clear();
    return false;
  }

  private maybeHandleBracketedPaste(data: string): boolean {
    const pasteStartIndex = this.pendingBracketedPaste ? -1 : data.indexOf(PASTE_START);
    if (!this.pendingBracketedPaste && pasteStartIndex === -1) {
      return false;
    }

    const beforePaste = this.pendingBracketedPaste ? '' : data.slice(0, pasteStartIndex);
    const pasteChunk = this.pendingBracketedPaste
      ? `${this.pendingBracketedPaste}${data}`
      : data.slice(pasteStartIndex);

    if (beforePaste) {
      super.handleInput(beforePaste);
    }

    const pasteEndIndex = pasteChunk.indexOf(PASTE_END);
    if (pasteEndIndex === -1) {
      this.pendingBracketedPaste = pasteChunk;
      return true;
    }

    this.pendingBracketedPaste = null;

    const pasteContent = pasteChunk.slice(PASTE_START.length, pasteEndIndex);
    const afterPaste = pasteChunk.slice(pasteEndIndex + PASTE_END.length);

    if (this.shouldPasteClipboardImage(pasteContent)) {
      const clipboardImage = getClipboardImage();
      if (clipboardImage) {
        this.onImagePaste?.(clipboardImage);
        if (afterPaste.length > 0) {
          this.handleInput(afterPaste);
        }
        return true;
      }
    }

    const clipboardImageForRemoteUrl = this.getClipboardImageForPastedRemoteImageUrl(pasteContent);
    if (clipboardImageForRemoteUrl) {
      this.onImagePaste?.(clipboardImageForRemoteUrl);
      if (afterPaste.length > 0) {
        this.handleInput(afterPaste);
      }
      return true;
    }

    const pastedImageSource = this.readPastedImageSource(pasteContent);
    if (pastedImageSource) {
      this.onImagePaste?.(pastedImageSource);
      if (afterPaste.length > 0) {
        this.handleInput(afterPaste);
      }
      return true;
    }

    super.handleInput(`${PASTE_START}${pasteContent}${PASTE_END}`);
    if (afterPaste.length > 0) {
      this.handleInput(afterPaste);
    }
    return true;
  }

  private shouldPasteClipboardImage(pasteContent: string): boolean {
    return Boolean(this.onImagePaste) && pasteContent.trim().length === 0;
  }

  private getClipboardImageForPastedRemoteImageUrl(pasteContent: string): ClipboardImage | null {
    if (!this.onImagePaste) {
      return null;
    }

    if (!this.normalizePastedImageUrl(this.normalizePastedPathLike(pasteContent) ?? '')) {
      return null;
    }

    return getClipboardImage();
  }

  private readPastedImageSource(pasteContent: string): ClipboardImage | null {
    if (!this.onImagePaste) {
      return null;
    }

    const normalizedPaste = this.normalizePastedPathLike(pasteContent);
    if (!normalizedPaste) {
      return null;
    }

    const imageUrl = this.normalizePastedImageUrl(normalizedPaste);
    if (imageUrl) {
      const mimeType = this.getImageMimeType(imageUrl);
      return mimeType
        ? {
            data: imageUrl,
            mimeType,
          }
        : null;
    }

    const filePath = this.normalizePastedFilePath(normalizedPaste);
    if (!filePath) {
      return null;
    }

    const mimeType = this.getImageMimeType(filePath);
    if (!mimeType) {
      return null;
    }

    try {
      if (!statSync(filePath).isFile()) {
        return null;
      }

      return {
        data: readFileSync(filePath).toString('base64'),
        mimeType,
      };
    } catch {
      return null;
    }
  }

  private normalizePastedPathLike(pasteContent: string): string | null {
    const trimmed = pasteContent.trim();
    if (!trimmed || trimmed.includes('\n')) {
      return null;
    }

    const unquoted =
      (trimmed.startsWith('"') && trimmed.endsWith('"')) || (trimmed.startsWith("'") && trimmed.endsWith("'"))
        ? trimmed.slice(1, -1)
        : trimmed;

    return unquoted.replace(/\\([ !$&'()\[\]{}])/g, '$1');
  }

  private normalizePastedImageUrl(pasteContent: string): string | null {
    if (!/^https?:\/\//i.test(pasteContent)) {
      return null;
    }

    try {
      const url = new URL(pasteContent);
      return this.getImageMimeType(url.toString()) ? url.toString() : null;
    } catch {
      return null;
    }
  }

  private normalizePastedFilePath(pasteContent: string): string | null {
    if (/^https?:\/\//i.test(pasteContent)) {
      return null;
    }

    if (/^file:\/\//i.test(pasteContent)) {
      try {
        return fileURLToPath(pasteContent);
      } catch {
        return null;
      }
    }

    return pasteContent;
  }

  private getImageMimeType(pathOrUrl: string): string | null {
    const extensionSource = /^https?:\/\//i.test(pathOrUrl) ? new URL(pathOrUrl).pathname : pathOrUrl;
    return IMAGE_MIME_TYPES_BY_EXTENSION[extname(extensionSource).toLowerCase()] ?? null;
  }

  private handleExplicitPaste(): boolean {
    if (this.onImagePaste) {
      const clipboardImage = getClipboardImage();
      if (clipboardImage) {
        this.onImagePaste(clipboardImage);
        return true;
      }
    }

    const clipboardText = getClipboardText();
    if (clipboardText) {
      const syntheticPaste = `${PASTE_START}${clipboardText}${PASTE_END}`;
      super.handleInput(syntheticPaste);
      return true;
    }

    return true;
  }

  /**
   * Accept the highlighted autocomplete item, repairing the leading slash that
   * pi-tui's applyCompletion drops for namespaced commands like `skill/<name>`.
   */
  private completeAutocompleteSelection({ appendTrailingSpace = false } = {}): boolean {
    if (!this.isShowingAutocomplete()) {
      return false;
    }

    const wasSlashCommand = this.getText().trimStart().startsWith('/');
    super.handleInput('\t');
    const completedText = this.getText();
    if (wasSlashCommand && !completedText.trimStart().startsWith('/')) {
      const repaired = completedText.trimStart();
      // pi-tui's slash-command branch inserts "<command> " with a trailing space,
      // but the file-path branch that namespaced commands fall into does not.
      // Only the Tab path leaves the text in the editor for further typing.
      const suffix = appendTrailingSpace && !repaired.includes(' ') ? ' ' : '';
      this.setText(`/${repaired}${suffix}`);
    }
    return wasSlashCommand;
  }

  /**
   * Capture the cursor position where dictation begins so the dictated run can be
   * inserted (and later replaced) in place, even when the cursor sits in the
   * middle of existing input.
   */
  private beginDictation(): void {
    const offset = this.getCursorOffset();
    const full = this.getText();
    this.voicePrefix = full.slice(0, offset);
    this.voiceSuffix = full.slice(offset);
    this.voiceTranscriptText = '';
    this.voiceDictationActive = true;
  }

  /**
   * Flatten the editor's {line, col} cursor into a single string offset over the
   * newline-joined text.
   */
  private getCursorOffset(): number {
    const lines = this.getText().split('\n');
    const { line, col } = (this as any).getCursor?.() ?? {
      line: lines.length - 1,
      col: lines[lines.length - 1]?.length ?? 0,
    };
    const clampedLine = Math.min(Math.max(line, 0), lines.length - 1);
    let offset = 0;
    for (let i = 0; i < clampedLine; i++) offset += (lines[i]?.length ?? 0) + 1; // +1 for the '\n'
    return offset + Math.min(Math.max(col, 0), lines[clampedLine]?.length ?? 0);
  }

  /**
   * Restore the cursor to a flat string offset over the newline-joined text.
   * Uses the editor's internal state directly since pi-tui exposes no public
   * cursor setter.
   */
  private setCursorOffset(offset: number): void {
    const lines = this.getText().split('\n');
    let remaining = Math.max(offset, 0);
    let lineIdx = 0;
    while (lineIdx < lines.length - 1 && remaining > (lines[lineIdx]?.length ?? 0)) {
      remaining -= (lines[lineIdx]?.length ?? 0) + 1;
      lineIdx += 1;
    }
    const col = Math.min(remaining, lines[lineIdx]?.length ?? 0);
    const state = (this as any).state;
    const setCursorCol = (this as any).setCursorCol;
    if (state && typeof setCursorCol === 'function') {
      state.cursorLine = lineIdx;
      setCursorCol.call(this, col);
    }
  }

  /**
   * Insert dictated text at the captured dictation anchor. Used for the final
   * (non-live) transcript path.
   */
  public insertVoiceTranscript(text: string): void {
    const trimmed = text.trim();
    if (!trimmed) return;
    this.applyDictation(trimmed);
  }

  /**
   * Replace the current dictated run with a new transcript. Used for live
   * transcription, where each partial result supersedes the previous one as the
   * user keeps speaking.
   */
  public replaceVoiceTranscript(text: string): void {
    // The user resumed typing before this async result arrived; honor their edit
    // rather than clobbering it with a stale partial.
    if (!this.voiceDictationActive) return;
    this.applyDictation(text.trim());
  }

  /**
   * Rebuild the input as prefix + dictated payload + suffix, keeping the dictated
   * run anchored at the cursor position where dictation began and leaving the
   * cursor just after the dictated text.
   */
  private applyDictation(trimmed: string): void {
    const needsLeadingSpace = this.voicePrefix.length > 0 && !/\s$/.test(this.voicePrefix);
    const payload = trimmed ? (needsLeadingSpace ? ` ${trimmed}` : trimmed) : '';
    this.voiceTranscriptText = payload;
    this.setText(this.voicePrefix + payload + this.voiceSuffix);
    this.setCursorOffset(this.voicePrefix.length + payload.length);
    // Programmatic insertion mutates editor state but does not repaint on its
    // own, so force a render to show the transcript immediately.
    this.requestEditorRender();
  }

  /**
   * Wrap up to `count` trailing dictated characters of a rendered content line in
   * the grey (muted) color. The underlying pi-tui editor produces plain text plus
   * a few artifacts that must be skipped: an APC hardware-cursor marker
   * (`\x1b_pi:c\x07`), a reverse-video cursor highlight (`\x1b[7m…\x1b[0m`), and
   * trailing padding spaces. We isolate the real content region (everything
   * before the cursor highlight / padding) and grey only its trailing characters,
   * leaving the cursor and padding untouched.
   *
   * Returns the recolored line and how many content characters were greyed.
   */
  private greyifyTrailing(
    line: string,
    count: number,
    greyOpen: string,
    textColorOpen: string,
  ): { line: string; consumed: number } {
    // Split the content region (real text) from the trailing artifacts: the
    // hardware-cursor marker, the cursor highlight, and any padding after it.
    const CURSOR_MARKER = '\x1b_pi:c\x07';
    const cursorHighlight = /\x1b\[7m[\s\S]*?\x1b\[0m/;
    let head = line;
    let tail = '';

    const markerIdx = line.indexOf(CURSOR_MARKER);
    if (markerIdx !== -1) {
      head = line.slice(0, markerIdx);
      tail = line.slice(markerIdx);
    } else {
      const hl = cursorHighlight.exec(line);
      if (hl) {
        head = line.slice(0, hl.index);
        tail = line.slice(hl.index);
      } else {
        // No cursor on this line: trailing run is padding spaces. Strip them so
        // we grey real characters, not the box padding.
        const trimmed = line.replace(/ +$/, '');
        head = trimmed;
        tail = line.slice(trimmed.length);
      }
    }

    // Within `head`, tokenize into SGR escapes and visible characters and grey
    // the trailing `count` visible characters.
    const tokens: Array<{ ansi: boolean; text: string }> = [];
    const re = /\x1b\[[0-9;]*m/g;
    let last = 0;
    let mt: RegExpExecArray | null;
    while ((mt = re.exec(head)) !== null) {
      if (mt.index > last) {
        for (const ch of head.slice(last, mt.index)) tokens.push({ ansi: false, text: ch });
      }
      tokens.push({ ansi: true, text: mt[0] });
      last = re.lastIndex;
    }
    for (const ch of head.slice(last)) tokens.push({ ansi: false, text: ch });

    let consumed = 0;
    let firstGreyIdx = -1;
    for (let i = tokens.length - 1; i >= 0 && consumed < count; i--) {
      if (!tokens[i]!.ansi) {
        firstGreyIdx = i;
        consumed += 1;
      }
    }
    if (firstGreyIdx === -1) return { line, consumed: 0 };

    const before = tokens
      .slice(0, firstGreyIdx)
      .map(t => t.text)
      .join('');
    const grey = tokens
      .slice(firstGreyIdx)
      .map(t => t.text)
      .join('');
    // Re-open the normal text color before the cursor/padding tail so only the
    // dictated run is grey.
    return { line: `${before}${greyOpen}${grey}${textColorOpen}${tail}`, consumed };
  }

  /**
   * Start or stop the "listening" prompt animation. While listening, the prompt
   * indicator pulses on its own timer so the user gets clear visual feedback
   * that the mic is recording.
   */
  public setVoiceListening(listening: boolean): void {
    if (listening === this.voiceListening) return;
    this.voiceListening = listening;
    if (listening) {
      this.beginDictation();
      this.voiceListenPhase = 0;
      this.voiceListenTimer ??= setInterval(() => {
        this.voiceListenPhase += 1;
        this.requestEditorRender();
      }, 120);
    } else if (this.voiceListenTimer) {
      clearInterval(this.voiceListenTimer);
      this.voiceListenTimer = null;
    }
    this.requestEditorRender();
  }

  /**
   * Push-to-talk space handling. Returns true when the space was consumed by
   * voice handling and must not be processed further.
   *
   * Normal spaces are typed instantly (no deferral, no lag). A held space is
   * detected from terminal auto-repeat: once SPACE_HOLD_REPEAT_THRESHOLD rapid
   * spaces arrive, the literal spaces already typed are deleted and recording
   * begins. While recording, repeats are swallowed and reset a release timer;
   * when repeats stop (key released) recording stops and transcribes.
   */
  private maybeHandleVoiceSpace(data: string): boolean {
    if (data !== ' ' || !this.voiceInput?.isEnabled()) {
      if (data !== ' ') {
        // Any non-space key ends a potential repeat burst.
        this.spaceRepeatCount = 0;
      }
      return false;
    }

    const now = Date.now();
    const gap = this.lastSpaceAt ? now - this.lastSpaceAt : Infinity;
    this.lastSpaceAt = now;

    // Already recording: swallow the repeat and keep the release timer alive.
    if (this.voiceRecordingActive) {
      this.armSpaceReleaseTimer();
      return true;
    }

    if (gap <= SPACE_REPEAT_MAX_GAP_MS) {
      this.spaceRepeatCount += 1;
    } else {
      this.spaceRepeatCount = 1;
    }

    // Threshold reached: this is a held key. Remove the literal spaces already
    // typed during the burst and start recording.
    if (this.spaceRepeatCount >= SPACE_HOLD_REPEAT_THRESHOLD) {
      const typedSpaces = SPACE_HOLD_REPEAT_THRESHOLD - 1;
      for (let i = 0; i < typedSpaces; i++) {
        // Backspace removes one previously inserted literal space.
        super.handleInput('\x7f');
      }
      this.spaceRepeatCount = 0;
      this.voiceRecordingActive = true;
      this.voiceInput.startRecording();
      this.armSpaceReleaseTimer();
      return true;
    }

    // Not yet confirmed as a hold: type the space normally (instant, no lag).
    return false;
  }

  private armSpaceReleaseTimer(): void {
    if (this.spaceReleaseTimer) {
      clearTimeout(this.spaceReleaseTimer);
    }
    this.spaceReleaseTimer = setTimeout(() => {
      this.spaceReleaseTimer = null;
      this.voiceRecordingActive = false;
      this.lastSpaceAt = 0;
      this.spaceRepeatCount = 0;
      void this.voiceInput?.stopRecording();
    }, SPACE_RELEASE_IDLE_MS);
  }

  handleInput(data: string): void {
    if (isEditingInput(data)) this.actionHandlers.get('editInput')?.();

    if (this.handleSelectKey(data)) {
      this.requestEditorRender();
      return;
    }

    if (this.selection.range()) {
      if (this.handleSelectionInput(data)) {
        this.requestEditorRender();
        return;
      }
    } else {
      // Drop an empty selection (e.g. Shift+← then Shift+→) so the next Shift+key starts from the cursor.
      this.selection.clear();
    }

    if (this.maybeHandleBracketedPaste(data)) {
      return;
    }

    if (this.maybeHandleVoiceSpace(data)) {
      return;
    }

    // Any genuine keystroke means the user is editing — stop greying the
    // dictated text so it now reads as their own input, and end the dictation
    // session so any late async transcript that arrives after this edit is
    // ignored instead of clobbering the user's input.
    this.voiceTranscriptText = '';
    this.voiceDictationActive = false;

    if (matchesKey(data, 'ctrl+v') || matchesKey(data, 'alt+v')) {
      this.handleExplicitPaste();
      return;
    }

    if (matchesKey(data, 'ctrl+c')) {
      const handler = this.actionHandlers.get('clear');
      if (handler) {
        handler();
        return;
      }
    }

    if (matchesKey(data, 'escape') && this.escapeEnabled) {
      const handler = this.actionHandlers.get('clear');
      if (handler) {
        handler();
        return;
      }
    }

    if (matchesKey(data, 'ctrl+d')) {
      if (this.getText().length === 0) {
        const handler = this.onCtrlD ?? this.actionHandlers.get('exit');
        if (handler) handler();
      }
      return;
    }

    if (matchesKey(data, 'ctrl+z')) {
      const handler = this.actionHandlers.get('suspend');
      if (handler) {
        handler();
        return;
      }
    }

    if (matchesKey(data, 'alt+z')) {
      const handler = this.actionHandlers.get('undo');
      if (handler) {
        handler();
        return;
      }
    }

    if (matchesKey(data, 'ctrl+t')) {
      const handler = this.actionHandlers.get('toggleThinking');
      if (handler) {
        handler();
        return;
      }
    }

    if (matchesKey(data, 'ctrl+e')) {
      const handler = this.actionHandlers.get('expandTools');
      if (handler) {
        handler();
        return;
      }
    }

    if (matchesKey(data, 'ctrl+g')) {
      const handler = this.actionHandlers.get('openBackgroundActivityCenter');
      if (handler) {
        handler();
        return;
      }
    }

    if (matchesKey(data, 'alt+g')) {
      const handler = this.actionHandlers.get('clearFinishedBackgroundActivities');
      if (handler) {
        handler();
        return;
      }
    }

    if (matchesKey(data, 'ctrl+f')) {
      const handler = this.actionHandlers.get('queueFollowUp');
      if (handler) {
        this.completeAutocompleteSelection();
        handler();
        return;
      }
    }

    if (matchesKey(data, 'enter')) {
      // Let pi-tui handle \+Enter newline workaround
      const lines = (this as any).state?.lines;
      const cursorCol = (this as any).state?.cursorCol;
      const currentLine = lines?.[(this as any).state?.cursorLine] || '';
      if (cursorCol > 0 && currentLine[cursorCol - 1] === '\\') {
        super.handleInput(data);
        return;
      }
      const handler = this.actionHandlers.get('followUp');
      if (handler) {
        if (this.isShowingAutocomplete() && !this.answersQuestion?.()) {
          if (this.completeAutocompleteSelection() && handler() !== false) {
            return;
          }
          return;
        }
        if (handler() !== false) {
          return;
        }
      }
    }

    if (matchesKey(data, 'shift+tab')) {
      const handler = this.actionHandlers.get('cycleMode');
      if (handler) {
        handler();
        return;
      }
    }

    if (matchesKey(data, 'tab') && this.isShowingAutocomplete()) {
      this.completeAutocompleteSelection({ appendTrailingSpace: true });
      return;
    }

    if (matchesKey(data, 'tab') && this.acceptPromptSuggestion()) {
      return;
    }

    if (matchesKey(data, 'ctrl+y')) {
      const handler = this.actionHandlers.get('toggleYolo');
      if (handler) {
        handler();
        return;
      }
    }

    super.handleInput(data);
  }
}
