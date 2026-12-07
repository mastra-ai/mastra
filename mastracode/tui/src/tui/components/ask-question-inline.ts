/**
 * Inline ask question component.
 * Shows a question with either selectable options or free-text input
 * directly in the conversation flow instead of as an overlay dialog.
 *
 * Supports three lifecycle phases:
 * 1. **Streaming** — Created early by handleToolInputStart with no args.
 *    As partial JSON arrives via handleToolInputDelta, `updateArgs()` feeds
 *    the question text and option labels into the bordered box progressively.
 * 2. **Active** — When handleAskQuestion fires, `activate()` wires up the
 *    interactive SelectList / Input and the submit/cancel callbacks.
 * 3. **Answered** — After the user responds, the box freezes with ✓/✗ icons.
 */

import {
  Container,
  getKeybindings,
  Input,
  truncateToWidth,
  visibleWidth,
  wrapTextWithAnsi,
} from '@earendil-works/pi-tui';
import type { Focusable, SelectItem, TUI } from '@earendil-works/pi-tui';
import {
  BOX_INDENT_STR,
  theme,
  getSelectListTheme,
  getEditorTheme,
  getThemeGeneration,
  menuCursor,
  menuSelected,
} from '../theme.js';
import type { ChatSpacingKind } from './chat-spacing.js';
import { MultilineInput } from './multiline-input.js';
import type { InlinePrompt } from './prompt-choices.js';
import { card } from './surface.js';
import { WrappingSelectList } from './wrapping-select-list.js';

/**
 * Selection mode for option prompts. `single_select` selects one option on Enter
 * (the default). `multi_select` lets the user toggle several options with Space and
 * confirm them together with Enter, returning all selected labels as an array.
 */
export type AskQuestionSelectionMode = 'single_select' | 'multi_select';

export interface AskQuestionInlineOptions {
  question: string;
  options?: Array<{ label: string; description?: string; recommended?: boolean }>;
  /** Controls whether options are single- or multi-select. Defaults to single_select. */
  selectionMode?: AskQuestionSelectionMode;
  /** Format the text shown after an answer is selected. Defaults to `question → answer`. */
  formatResult?: (answer: string) => string;
  /** If provided, determines whether an answer should be shown with error styling (red ✗). */
  isNegativeAnswer?: (answer: string) => boolean;
  /** Allow submitting an empty string in free-text mode. */
  allowEmptyInput?: boolean;
  /** Show the "Custom response..." option in select mode. Defaults to true. */
  allowCustomResponse?: boolean;
  /**
   * Use a multiline editor for free-text input (Shift+Enter / \+Enter for new lines).
   * Defaults to false — most prompts ask for short answers like names, paths, or yes/no.
   * Enable for prompts that legitimately want paragraph-length replies (e.g. ask_user).
   */
  multiline?: boolean;
  /**
   * Answer in the prompt slot: options open there in place of the input (renderChoices) and free text is typed
   * into the input itself (submitTypedAnswer); the card in the chat keeps one row for the answer.
   */
  inSlot?: boolean;
  /** What Esc does, shown in the hint as `Esc to <escapeLabel>`. Defaults to `skip`. */
  escapeLabel?: string;
  onSubmit: (answer: string) => void;
  /**
   * Called instead of `onSubmit` when the prompt is multi-select, with every selected
   * option label. Falls back to `onSubmit` with a comma-joined string when omitted.
   */
  onSubmitMulti?: (answers: string[]) => void;
  onCancel: () => void;
}

/**
 * A renderable that wraps the ask-question content in a full bordered box
 * (┌─┐ / │ │ / └─┘) including the interactive SelectList or Input.
 */
export class AskQuestionBorderedBox {
  questionLines: string[];
  private cachedLines?: string[];
  private cachedWidth?: number;
  private cachedThemeGeneration?: number;
  private selectList?: WrappingSelectList;
  private input?: Input | MultilineInput;
  private hintText: string;
  items: Array<{ label: string; description?: string; recommended?: boolean }>;
  private answered = false;
  private cancelled = false;
  private selectedValue?: string;
  /** Selected option labels when the box was answered in multi-select mode. */
  private selectedValues?: string[];
  private answerIsNegative = false;
  /** True when created during streaming, before activate() is called */
  private streaming = false;
  /** Rows the card last took while waiting for an answer; the settled card keeps this height. */
  private liveHeight = 0;
  /** Answered in the prompt slot: the card shows one row for the answer instead of the list or field. */
  compact = false;

  constructor(
    questionLines: string[],
    hintText: string,
    items: Array<{ label: string; description?: string; recommended?: boolean }>,
    selectList?: WrappingSelectList,
    input?: Input | MultilineInput,
    streaming?: boolean,
  ) {
    this.questionLines = questionLines;
    this.hintText = hintText;
    this.items = items;
    this.selectList = selectList;
    this.input = input;
    this.streaming = streaming ?? false;
  }

  invalidate() {
    this.dropCache();
    this.selectList?.invalidate();
  }

  private dropCache() {
    this.cachedLines = undefined;
    this.cachedWidth = undefined;
    this.cachedThemeGeneration = undefined;
  }

  setInteractive(selectList?: WrappingSelectList, input?: Input | MultilineInput, hintText?: string) {
    this.streaming = false;
    this.selectList = selectList;
    this.input = input;
    if (hintText) this.hintText = hintText;
    this.dropCache();
  }

  setAnswered(selectedValue: string, isNegative: boolean) {
    this.streaming = false;
    this.answered = true;
    this.selectedValue = selectedValue;
    this.answerIsNegative = isNegative;
    this.dropCache();
  }

  setAnsweredMulti(selectedValues: string[]) {
    this.streaming = false;
    this.answered = true;
    this.selectedValues = selectedValues;
    this.answerIsNegative = false;
    this.dropCache();
  }

  setCancelled() {
    this.streaming = false;
    this.answered = true;
    this.cancelled = true;
    this.dropCache();
  }

  render(width: number): string[] {
    // Only settled (answered/cancelled) boxes are cached: their content can no
    // longer change (updateArgs and activate guard on `answered`), and long
    // threads are full of them. Streaming and interactive states render live so
    // option-list selection and partial args always reflect current state.
    if (this.answered) {
      if (this.cachedLines && this.cachedWidth === width && this.cachedThemeGeneration === getThemeGeneration()) {
        return this.cachedLines;
      }
      const result = this.renderSafe(width);
      // Hold the height the card had while it was waiting so answering doesn't pull the prompt up.
      while (result.length < this.liveHeight) result.push('');
      this.cachedLines = result;
      this.cachedWidth = width;
      this.cachedThemeGeneration = getThemeGeneration();
      return result;
    }
    const result = this.renderSafe(width);
    this.liveHeight = result.length;
    return result;
  }

  private renderSafe(width: number): string[] {
    try {
      return this._render(width);
    } catch {
      // Fallback: a minimal card so the TUI doesn't crash
      return card(theme.getTheme().dim, [theme.fg('dim', '(render error)')]);
    }
  }

  /**
   * Borderless card with a colored left bar (▎):
   * - waiting for an answer: accent bar, bold question, → options, hint
   * - answered: muted question with the options frozen (✓ on the chosen ones), or "✓ answer" for
   *   free text; a card answered live keeps the height it had while waiting (see render)
   */
  private _render(width: number): string[] {
    const t = theme.getTheme();
    // "▎ " = 2 columns
    const innerWidth = Math.max(1, width - BOX_INDENT_STR.length - 2);
    const wrap = (text: string, style: (s: string) => string) =>
      wrapTextWithAnsi(text, innerWidth).map(line => style(line));
    const question = (style: (s: string) => string) =>
      this.questionLines.flatMap(line => (line ? wrap(line, style) : ['']));
    const out = (color: string, lines: string[]) =>
      card(
        color,
        lines.map(line => truncateToWidth(line, innerWidth)),
      ).map(line => BOX_INDENT_STR + line);
    const icon = this.answerIsNegative ? theme.fg('error', '✗') : theme.fg('success', '✓');

    if (this.streaming) {
      // Options appear dimmed as they stream in; no interactivity yet.
      return out(t.dim, [
        ...question(s => theme.bold(theme.fg('text', s))),
        '',
        ...this.items.flatMap(item => wrap(item.label, s => theme.fg('dim', `  ${s}`))),
        theme.fg('dim', '…'),
      ]);
    }

    if (this.answered) {
      const asked = question(s => theme.fg('muted', s));
      const cancelledLine = `${theme.fg('error', '✗')} ${theme.fg('dim', '(cancelled)')}`;
      if (this.compact) {
        // One row, where the card waited for the answer.
        const answers = this.selectedValues ?? (this.selectedValue != null ? [this.selectedValue] : []);
        const answer = answers.join(', ').split('\n')[0] ?? '';
        const shown = answers.join(', ').includes('\n') ? `${answer} …` : answer;
        return out(t.border, [
          ...asked,
          '',
          this.cancelled ? cancelledLine : `${icon} ${theme.fg('secondary', shown)}`,
        ]);
      }
      if (this.items.length > 0) {
        // Option prompts keep their list in place: ✓ on the chosen options, the rest dimmed.
        const chosen = new Set(this.selectedValues ?? (this.selectedValue != null ? [this.selectedValue] : []));
        const optionLines = this.items.flatMap(item => {
          const picked = !this.cancelled && chosen.has(item.label);
          return wrapTextWithAnsi(item.label, Math.max(1, innerWidth - 2)).map(
            (line, j) => `${picked && j === 0 ? icon : ' '} ${theme.fg(picked ? 'secondary' : 'dim', line)}`,
          );
        });
        return out(t.border, [...asked, '', ...optionLines, ...(this.cancelled ? [cancelledLine] : [])]);
      }
      if (this.cancelled) return out(t.border, [...asked, '', cancelledLine]);
      const answers = this.selectedValues ?? (this.selectedValue != null ? [this.selectedValue] : []);
      if (answers.length === 0) return out(t.border, asked);
      const answerLines = answers.flatMap((answer, i) =>
        wrapTextWithAnsi(answer, Math.max(1, innerWidth - 2)).map(
          (line, j) => `${j === 0 ? icon : ' '} ${theme.fg('secondary', line)}`,
        ),
      );
      return out(t.border, [...asked, '', ...answerLines]);
    }

    // Waiting for an answer
    if (this.compact) {
      return out(t.accent, [...question(s => theme.bold(theme.fg('text', s))), '', theme.fg('dim', this.hintText)]);
    }
    const body = this.selectList ? this.selectList.render(innerWidth) : this.input ? this.input.render(innerWidth) : [];
    return out(t.accent, [
      ...question(s => theme.bold(theme.fg('text', s))),
      '',
      ...body,
      '',
      theme.fg('dim', this.hintText),
    ]);
  }
}

/** Option list styling shared by inline prompts: the menus' accent → cursor and bold label, ●/○ toggles. */
export const INLINE_CARD_LIST_STYLE = {
  get cursor() {
    return menuCursor();
  },
  get checked() {
    return theme.fg('accent', '●') + '   ';
  },
  get unchecked() {
    return theme.fg('dim', '○') + '   ';
  },
  selectedLabel: (label: string) => menuSelected(label),
};

export class AskQuestionInlineComponent extends Container implements Focusable, InlinePrompt {
  private borderedBox: AskQuestionBorderedBox;
  private selectList?: WrappingSelectList;
  private input?: Input | MultilineInput;
  private tui?: TUI;
  private onSubmit?: (answer: string) => void;
  private onSubmitMulti?: (answers: string[]) => void;
  private onCancel?: () => void;
  private isNegativeAnswer?: (answer: string) => boolean;
  private allowEmptyInput = false;
  private multiline = false;
  private allowCustomResponse = true;
  private multiSelect = false;
  private answered = false;
  /** Answered in the prompt slot (see AskQuestionInlineOptions.inSlot). */
  private inSlot = false;
  /** Waiting for free text typed into the input itself. */
  private typedAnswer = false;
  private escapeLabel = 'skip';

  /**
   * Create a pre-answered instance for rendering from chat history.
   * No interactive elements — just shows the question and the answer in the bordered box.
   */
  static fromHistory(
    question: string,
    options: Array<{ label: string; description?: string; recommended?: boolean }> | undefined,
    answer: string,
    cancelled: boolean,
  ): AskQuestionInlineComponent {
    const component = AskQuestionInlineComponent.createStreaming();
    component.updateArgs({ question, options });
    component.answered = true;
    if (cancelled) {
      component.borderedBox.setCancelled();
    } else {
      component.borderedBox.setAnswered(answer, false);
    }
    return component;
  }

  /**
   * Create a streaming instance for early rendering during tool input streaming.
   * Shows the bordered box with "…" indicator. Call updateArgs() as partial JSON
   * arrives, then activate() when the question event fires.
   */
  static createStreaming(tui?: TUI): AskQuestionInlineComponent {
    const component = new AskQuestionInlineComponent();
    component.tui = tui;
    return component;
  }

  private _focused = false;
  get focused(): boolean {
    return this._focused;
  }
  set focused(value: boolean) {
    this._focused = value;
    if (!this.answered && this.input) {
      this.input.focused = value;
    }
  }

  render(width: number): string[] {
    try {
      return super.render(width);
    } catch {
      return [
        BOX_INDENT_STR + theme.fg('dim', '╭──── Question ────╮'),
        BOX_INDENT_STR + theme.fg('dim', '│ (render error)   │'),
        BOX_INDENT_STR + theme.fg('dim', '╰──────────────────╯'),
      ];
    }
  }

  /**
   * Private constructor — use static factories or the options constructor.
   */
  constructor(options?: AskQuestionInlineOptions, _ui?: TUI) {
    super();

    this.tui = _ui;

    if (options) {
      // Full construction with interactive elements
      this.onSubmit = options.onSubmit;
      this.onSubmitMulti = options.onSubmitMulti;
      this.onCancel = options.onCancel;
      this.isNegativeAnswer = options.isNegativeAnswer;
      this.allowEmptyInput = Boolean(options.allowEmptyInput);
      this.multiline = Boolean(options.multiline);
      this.allowCustomResponse = options.allowCustomResponse ?? true;
      this.multiSelect = options.selectionMode === 'multi_select';
      this.inSlot = Boolean(options.inSlot);
      this.escapeLabel = options.escapeLabel ?? 'skip';

      const questionLines = options.question.split('\n');

      let hintText: string;
      if (options.options && options.options.length > 0) {
        hintText = this.selectHintText();
        this.buildSelectMode(options.options);
      } else {
        hintText = this.inputHintText();
        this.buildInputMode();
      }

      this.borderedBox = new AskQuestionBorderedBox(
        questionLines,
        hintText,
        options.options || [],
        this.selectList,
        this.input,
      );
      this.borderedBox.compact = this.inSlot;
    } else {
      // Streaming mode — empty bordered box, will be populated by updateArgs()
      this.borderedBox = new AskQuestionBorderedBox([], '', [], undefined, undefined, true);
    }

    this.addChild(this.borderedBox as any);
  }

  /**
   * Update the question text and options from streaming partial args.
   * Called during tool input delta streaming.
   */
  updateArgs(args: unknown): void {
    if (this.answered) return;
    if (!args || typeof args !== 'object') return;
    const a = args as Record<string, unknown>;
    if (typeof a.question === 'string') {
      this.borderedBox.questionLines = a.question.split('\n');
    }
    if (Array.isArray(a.options)) {
      this.borderedBox.items = a.options.filter(
        (o: unknown): o is { label: string; description?: string; recommended?: boolean } =>
          typeof o === 'object' && o !== null && typeof (o as any).label === 'string',
      );
    }
  }

  /**
   * Activate the interactive elements (SelectList or Input) and wire up callbacks.
   * Called by handleAskQuestion when the question event fires after streaming.
   */
  activate(options: {
    question: string;
    options?: Array<{ label: string; description?: string; recommended?: boolean }>;
    selectionMode?: AskQuestionSelectionMode;
    isNegativeAnswer?: (answer: string) => boolean;
    allowEmptyInput?: boolean;
    allowCustomResponse?: boolean;
    multiline?: boolean;
    inSlot?: boolean;
    tui?: TUI;
    onSubmit: (answer: string) => void;
    onSubmitMulti?: (answers: string[]) => void;
    onCancel: () => void;
  }): void {
    if (this.answered) return;
    if (options.tui) this.tui = options.tui;
    this.onSubmit = options.onSubmit;
    this.onSubmitMulti = options.onSubmitMulti;
    this.onCancel = options.onCancel;
    this.isNegativeAnswer = options.isNegativeAnswer;
    this.allowEmptyInput = Boolean(options.allowEmptyInput);
    this.allowCustomResponse = options.allowCustomResponse ?? true;
    this.multiline = Boolean(options.multiline);
    this.multiSelect = options.selectionMode === 'multi_select';
    this.inSlot = Boolean(options.inSlot);
    this.borderedBox.compact = this.inSlot;

    // Update question text and items to final values
    this.borderedBox.questionLines = options.question.split('\n');
    this.borderedBox.items = options.options || [];

    // Build interactive elements
    let hintText: string;
    if (options.options && options.options.length > 0) {
      hintText = this.selectHintText();
      this.buildSelectMode(options.options);
    } else {
      hintText = this.inputHintText();
      this.buildInputMode();
    }

    // Switch bordered box out of streaming mode
    this.borderedBox.setInteractive(this.selectList, this.input, hintText);
  }

  private static readonly CUSTOM_RESPONSE_VALUE = '__custom_response__';

  /** Hint line shown under an option list, tailored to single- vs multi-select. */
  private selectHintText(): string {
    if (this.inSlot) return 'Pick an answer below';
    return this.multiSelect
      ? `Space to toggle · Enter to confirm · Esc to ${this.escapeLabel}`
      : `↑↓ to navigate · Enter to select · Esc to ${this.escapeLabel}`;
  }

  /** Hint line for a free-text answer. */
  private inputHintText(): string {
    if (this.inSlot) return `Type your answer below · Esc to ${this.escapeLabel}`;
    return this.useMultiline()
      ? `Enter to submit · Shift+Enter/\\+Enter for new line · Esc to ${this.escapeLabel}`
      : `Enter to submit · Esc to ${this.escapeLabel}`;
  }

  private buildSelectMode(opts: Array<{ label: string; description?: string; recommended?: boolean }>): void {
    const items: SelectItem[] = opts.map(opt => {
      const label = opt.recommended ? `${opt.label}  ${theme.fg('accent', '(recommended)')}` : opt.label;
      return {
        value: opt.label,
        label: opt.description ? `${label}  ${theme.fg('dim', opt.description)}` : label,
      };
    });

    // "Custom response..." only applies to single-select: it switches to free-text.
    // Multi-select toggles a fixed option set, so the escape hatch doesn't apply.
    if (this.allowCustomResponse && !this.multiSelect) {
      items.push({
        value: AskQuestionInlineComponent.CUSTOM_RESPONSE_VALUE,
        label: theme.fg('dim', '✎ Custom response...'),
      });
    }

    this.selectList = new WrappingSelectList(
      items,
      Math.min(items.length, 8),
      getSelectListTheme(),
      this.multiSelect,
      INLINE_CARD_LIST_STYLE,
    );

    if (this.multiSelect) {
      this.selectList.onConfirmMulti = (selected: SelectItem[]) => {
        this.handleMultiAnswer(selected.map(item => item.value));
      };
    } else {
      this.selectList.onSelect = (item: SelectItem) => {
        if (item.value === AskQuestionInlineComponent.CUSTOM_RESPONSE_VALUE) {
          this.switchToCustomInput();
          return;
        }
        this.handleAnswer(item.value);
      };
    }
    this.selectList.onCancel = () => {
      this.handleCancel();
    };
  }

  private switchToCustomInput(): void {
    // Tear down the select list and switch to free-text input
    this.selectList = undefined;
    this.buildInputMode();

    // Clear items so the answered state renders as free-text, not select
    this.borderedBox.items = [];
    this.borderedBox.setInteractive(undefined, this.input, this.inputHintText());
  }

  /** Whether this prompt should render a multiline editor (vs a single-line input). */
  private useMultiline(): boolean {
    return this.multiline && Boolean(this.tui);
  }

  private buildInputMode(): void {
    if (this.inSlot) {
      // The answer is typed into the input itself (submitTypedAnswer), not a field of its own.
      this.input = undefined;
      this.typedAnswer = true;
      return;
    }
    if (this.useMultiline()) {
      // Multiline editor — opted in by callers that expect paragraph-length answers.
      const multilineInput = new MultilineInput(this.tui!, getEditorTheme());
      multilineInput.allowEmptySubmit = this.allowEmptyInput;
      multilineInput.onSubmit = (value: string) => {
        // Trim only for the emptiness decision; forward the raw value
        // so leading indentation / trailing newlines survive.
        if (value.trim() || this.allowEmptyInput) {
          this.handleAnswer(value);
        }
      };
      multilineInput.onEscape = () => {
        this.handleCancel();
      };
      this.input = multilineInput;
    } else {
      // Single-line input — the right default for short answers (paths, names, yes/no).
      this.input = new Input();
      this.input.onSubmit = (value: string) => {
        const trimmed = value.trim();
        if (trimmed || this.allowEmptyInput) {
          this.handleAnswer(trimmed);
        }
      };
      (this.input as any).keybindings = getKeybindings();
    }

    // Carry focus over so callers (constructor, activate, switchToCustomInput)
    // don't have to reapply it manually after rebuilding the input.
    this.input.focused = this._focused;
  }

  answer(answer: string, isNegative = false): void {
    if (this.answered) return;
    this.answered = true;

    this.borderedBox.setAnswered(answer, isNegative);
  }

  private handleAnswer(answer: string): void {
    if (this.answered) return;
    const isNegative = this.isNegativeAnswer?.(answer) ?? false;
    this.answer(answer, isNegative);

    this.onSubmit?.(answer);
  }

  private handleMultiAnswer(answers: string[]): void {
    if (this.answered) return;
    this.answered = true;
    this.borderedBox.setAnsweredMulti(answers);

    // Prefer the array-shaped callback; fall back to a comma-joined string so
    // single-select-only callers still receive a usable answer.
    if (this.onSubmitMulti) {
      this.onSubmitMulti(answers);
    } else {
      this.onSubmit?.(answers.join(', '));
    }
  }

  private handleCancel(): void {
    if (this.answered) return;
    this.answered = true;

    this.borderedBox.setCancelled();

    this.onCancel?.();
  }

  /**
   * Retract the question without invoking any submit/cancel callback. Used when
   * the underlying tool suspension was cancelled (the suspended run died, e.g.
   * its snapshot failed to persist), so an answer could never be delivered.
   */
  dismiss(): void {
    if (this.answered) return;
    this.answered = true;
    this.focused = false;

    this.borderedBox.setCancelled();
  }

  handleInput(data: string): void {
    if (this.answered) return;

    if (this.selectList) {
      this.selectList.handleInput(data);
    } else if (this.typedAnswer) {
      if (getKeybindings().matches(data, 'tui.select.cancel')) this.handleCancel();
    } else if (this.input) {
      const kb = getKeybindings();
      if (kb.matches(data, 'tui.select.cancel')) {
        this.handleCancel();
        return;
      }
      this.input.handleInput(data);
    }
  }

  getChatSpacingKind(): ChatSpacingKind {
    return 'other';
  }

  /** Whether the answer is typed into the input (free text answered in the prompt slot). */
  get takesTypedAnswer(): boolean {
    return this.typedAnswer && !this.answered;
  }

  /** The input's submitted text, as the answer; empty text is ignored unless empty answers are allowed. */
  submitTypedAnswer(text: string): boolean {
    if (!this.takesTypedAnswer || (!text.trim() && !this.allowEmptyInput)) return false;
    this.handleAnswer(this.multiline ? text : text.trim());
    return true;
  }

  /** The option list, drawn in the prompt slot in place of the input. */
  renderChoices(width: number): string[] {
    if (!this.selectList) return [];
    const hint = this.multiSelect
      ? `Space to toggle · Enter to confirm · Esc to ${this.escapeLabel}`
      : `Enter to select · Esc to ${this.escapeLabel}`;
    return [...this.selectList.render(width), '', theme.fg('dim', hint)];
  }

  /** No options left to pick: answered, cancelled, or the answer is now typed into the input. */
  get settled(): boolean {
    return this.answered || !this.selectList;
  }
}
