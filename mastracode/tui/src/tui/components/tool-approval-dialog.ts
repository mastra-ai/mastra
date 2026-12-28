/**
 * Tool approval prompt: the question in the chat, directly under the pending tool call, and the key
 * choices in the prompt slot in place of the input (see prompt-choices.ts).
 *
 * Keyboard shortcuts:
 *   y       — approve this one call
 *   n / Esc — decline this call
 *   a       — always allow this category for this thread
 *   Y       — switch to YOLO mode (approve all)
 *   Ctrl+E  — show / hide long arguments in full (when the card lists them)
 */
import { getKeybindings, truncateToWidth, visibleWidth, wrapTextWithAnsi } from '@earendil-works/pi-tui';
import type { Component, Focusable } from '@earendil-works/pi-tui';
import { safeStringify } from '@mastra/core/utils';
import chalk from 'chalk';
import { decodePrintableShortcut } from '../key-input.js';
import { theme } from '../theme.js';
import type { InlinePrompt } from './prompt-choices.js';
import { card } from './surface.js';

/** Long argument values (e.g. file contents) stop after this many lines until expanded with Ctrl+E. */
const TARGET_MAX_LINES = 40;

/**
 * Arguments come from the model, so control characters must not reach the terminal: escape sequences could
 * restyle, move or clear what the card shows. They're shown as visible \xNN escapes (the card shows exactly
 * what gets approved); newlines stay, CRLF becomes a newline and tabs become spaces.
 */
function escapeControls(text: string): string {
  return text
    .replace(/\r\n/g, '\n')
    .replace(/\t/g, '  ')
    .replace(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f]/g, c => `\\x${c.charCodeAt(0).toString(16).padStart(2, '0')}`);
}

export type ApprovalAction =
  | { type: 'approve' }
  | { type: 'decline' }
  | { type: 'always_allow_category' }
  | { type: 'yolo' };

export interface ToolApprovalDialogOptions {
  toolCallId: string;
  toolName: string;
  args: unknown;
  /** Human-readable category label, e.g. "Edit" or "Execute" */
  categoryLabel?: string;
  /**
   * Name the tool and list its arguments in the card. Set when no visible tool row shows this exact call,
   * e.g. a wrapper tool asking approval for an inner tool, or a tool without a call row.
   */
  showTarget?: boolean;
  onAction: (action: ApprovalAction) => void;
  /** Re-render after the card changes on its own (Ctrl+E). */
  requestRender?: () => void;
}

export class ToolApprovalDialogComponent implements Component, Focusable, InlinePrompt {
  private toolName: string;
  private args: unknown;
  private categoryLabel: string | undefined;
  private showTarget: boolean;
  private onAction: (action: ApprovalAction) => void;
  private requestRender?: () => void;
  private expanded = false;
  private resolved = false;

  // Focusable implementation
  private _focused = false;
  get focused(): boolean {
    return this._focused;
  }
  set focused(value: boolean) {
    this._focused = value;
  }

  constructor(options: ToolApprovalDialogOptions) {
    this.toolName = options.toolName;
    this.args = options.args;
    this.categoryLabel = options.categoryLabel;
    this.showTarget = options.showTarget ?? false;
    this.onAction = options.onAction;
    this.requestRender = options.requestRender;
  }

  invalidate(): void {}

  /**
   * Nothing in the chat when the pending tool call's row above already shows the command / path: the whole
   * question is drawn where the input is (renderChoices). When no visible row shows this exact call
   * (`showTarget`), the chat names the tool and lists its arguments:
   *   ▎ Allow write_file?
   *   ▎   path: src/auth.ts
   */
  render(width: number): string[] {
    if (!this.showTarget) return [];
    const warning = theme.getTheme().warning;
    const room = width - 2; // "▎ "
    const label = theme.bold(theme.fg('text', `Allow ${this.toolName}?`));
    const argRows = this.targetArgRows(room - 2).map(row => theme.fg('muted', `  ${row}`));
    return card(warning, [label, ...argRows]).map(l => truncateToWidth(l, width));
  }

  /**
   * The key choices, packed into as few rows as fit, after "Allow?" unless the chat already asks:
   *   Allow?   y yes  ·  a always allow Execute  ·  Y YOLO  ·  n no
   */
  renderChoices(width: number): string[] {
    const warning = theme.getTheme().warning;
    const key = (k: string, label: string) => `${chalk.bold.hex(warning)(k)} ${theme.fg('muted', label)}`;
    const always = this.categoryLabel ? `always allow ${this.categoryLabel}` : 'always allow category';
    const options = [key('y', 'yes'), key('a', always), key('Y', 'YOLO'), key('n', 'no')];
    const sep = theme.fg('dim', '  ·  ');
    if (!this.showTarget) {
      const line = `${theme.bold(theme.fg('text', 'Allow?'))}   ${options.join(sep)}`;
      if (visibleWidth(line) <= width) return [line];
    }
    const rows: string[] = this.showTarget ? [] : [theme.bold(theme.fg('text', 'Allow?'))];
    let row = '';
    for (const option of options) {
      const next = row ? `${row}${sep}${option}` : option;
      if (row && visibleWidth(next) > width) {
        rows.push(row);
        row = option;
      } else {
        row = next;
      }
    }
    rows.push(row);
    return rows.map(l => truncateToWidth(l, width));
  }

  get settled(): boolean {
    return this.resolved;
  }

  /**
   * Every argument in full, wrapped to `width`: this is what gets approved, so nothing is cut to one line.
   * Very long values (file contents and the like) stop after TARGET_MAX_LINES until Ctrl+E shows the rest.
   */
  private targetArgRows(width: number): string[] {
    const args = this.args;
    if (args === null || args === undefined || typeof args !== 'object')
      return [escapeControls(String(args ?? '(none)'))];
    const entries = Object.entries(args as Record<string, unknown>).filter(([, v]) => v !== null && v !== undefined);
    if (entries.length === 0) return ['(none)'];
    const rows: string[] = [];
    for (const [key, value] of entries) {
      const text = escapeControls(`${key}: ${typeof value === 'string' ? value : safeStringify(value)}`);
      const wrapped = text.split('\n').flatMap(line => (line ? wrapTextWithAnsi(line, Math.max(10, width)) : ['']));
      if (this.expanded || wrapped.length <= TARGET_MAX_LINES) {
        rows.push(...wrapped);
      } else {
        rows.push(...wrapped.slice(0, TARGET_MAX_LINES));
        rows.push(`… ${wrapped.length - TARGET_MAX_LINES} more lines · ctrl+e to show all`);
      }
    }
    return rows;
  }

  /**
   * Whether Ctrl+E belongs to the card (it lists the arguments). Otherwise Ctrl+E keeps its usual job of
   * expanding the tool row above, so a collapsed preview can be read in full before approving.
   */
  handlesExpand(): boolean {
    return this.showTarget;
  }

  /** Arguments as "key: value" lines (used by tests and for tools without a call row). */
  describeArgs(): string {
    return this.formatArgs(this.args);
  }

  get tool(): string {
    return this.toolName;
  }

  private formatArgs(args: unknown): string {
    if (args === null || args === undefined) {
      return '(none)';
    }

    if (typeof args !== 'object') {
      return String(args);
    }

    const entries = Object.entries(args as Record<string, unknown>);
    if (entries.length === 0) return '(none)';

    const lines: string[] = [];
    for (const [key, value] of entries) {
      let str: string;
      if (typeof value === 'string') {
        str = value;
      } else {
        str = safeStringify(value);
      }
      const maxLen = 120;
      const firstLine = str.split('\n')[0] ?? '';
      const lineCount = typeof value === 'string' ? str.split('\n').length : 0;
      const suffix = lineCount > 1 ? ` (${lineCount} lines)` : '';
      const display = firstLine.length > maxLen ? firstLine.slice(0, maxLen) + '…' : firstLine;
      lines.push(`${key}: ${display}${suffix}`);
    }
    return lines.join('\n');
  }

  private emit(action: ApprovalAction): void {
    if (this.resolved) return;
    this.resolved = true;
    this.onAction(action);
  }

  handleInput(data: string): void {
    if (this.resolved) return;
    const kb = getKeybindings();

    // Escape to decline
    if (kb.matches(data, 'tui.select.cancel')) {
      this.emit({ type: 'decline' });
      return;
    }

    // Ctrl+E shows long arguments in full, so nothing has to be approved unseen.
    if (data === '\x05' && this.showTarget) {
      this.expanded = !this.expanded;
      this.requestRender?.();
      return;
    }

    switch (decodePrintableShortcut(data)) {
      case 'y':
        this.emit({ type: 'approve' });
        break;
      case 'n':
        this.emit({ type: 'decline' });
        break;
      case 'a':
        this.emit({ type: 'always_allow_category' });
        break;
      case 'Y':
        this.emit({ type: 'yolo' });
        break;
    }
  }
}
