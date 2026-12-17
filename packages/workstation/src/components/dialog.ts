import { visibleWidth } from '@earendil-works/pi-tui';
import { safeText } from '../conversation.js';
import type { Theme } from '../theme.js';
import { errorState, stateLabels, wrap } from './chrome.js';
import type { ViewState } from './chrome.js';
import { isKey } from './keys.js';
import { fitLine, paint } from './style.js';
import { TextField } from './text-field.js';

export interface DialogField {
  id: string;
  label: string;
  value?: string;
  placeholder?: string;
  /** Submitting refuses while this field is blank. */
  required?: boolean;
}

export interface DialogChoice {
  id: string;
  label: string;
  hint?: string;
  /** Marked as the one in effect now. */
  current?: boolean;
}

export interface DialogOptions {
  title: string;
  /** Explanation under the title. */
  note?: string;
  /** Inputs, in order. With neither fields nor choices the dialog is a plain confirmation. */
  fields?: DialogField[];
  /** One is chosen with Enter or a click. Set `choices` later when they arrive. */
  choices?: DialogChoice[];
  /** Shown in place of the content while it loads or after it failed. */
  state?: ViewState;
  submitLabel?: string;
  /**
   * Every field value, trimmed, and the chosen entry in a list dialog. A rejection shows inside
   * the dialog and keeps what was typed; closing on success is the caller's move.
   */
  onSubmit: (result: { values: Record<string, string>; choice?: DialogChoice }) => void | Promise<void>;
  onCancel: () => void;
  /** Called when async work settles (a submission finished or failed), so the host repaints. */
  onChange?: () => void;
}

/** What one rendered dialog row answers to when clicked. */
type RowTarget =
  | { kind: 'field'; index: number }
  | { kind: 'choice'; index: number }
  | { kind: 'buttons'; submit: [number, number]; cancel: [number, number] };

const BOX = 56;

/**
 * A modal that collects info, names and data: a form of labelled fields, a list to choose from, or
 * a plain confirmation. Tab and the arrows move, Enter confirms, Escape cancels without acting, and
 * the mouse works everywhere a key does. While a submission runs, nothing else gets in.
 */
export class Dialog {
  readonly #fields: { spec: DialogField; field: TextField }[];
  #choices: DialogChoice[];
  #state?: ViewState;
  /** Index into fields, then one past them is the submit button, two past is cancel. */
  #focus = 0;
  #cursor = 0;
  #busy = false;
  #error?: ViewState;
  #message?: string;
  #targets: (RowTarget | undefined)[] = [];

  constructor(private readonly options: DialogOptions) {
    this.#fields = (options.fields ?? []).map(spec => {
      const field = new TextField({ placeholder: spec.placeholder, onSubmit: () => this.#submit() });
      if (spec.value) field.value = spec.value;
      return { spec, field };
    });
    this.#choices = options.choices ?? [];
    this.#state = options.state;
    this.#cursor = Math.max(
      0,
      this.#choices.findIndex(choice => choice.current),
    );
  }

  /** List dialogs load their entries after opening; arriving clears the loading state. */
  set choices(next: DialogChoice[]) {
    this.#choices = next;
    this.#state = undefined;
    this.#cursor = Math.max(
      0,
      next.findIndex(choice => choice.current),
    );
  }

  set state(next: ViewState | undefined) {
    this.#state = next;
  }

  get busy(): boolean {
    return this.#busy;
  }

  /** Backs out, unless a submission is mid-flight. A click outside the box lands here. */
  cancel(): void {
    if (!this.#busy) this.options.onCancel();
  }

  #list(): boolean {
    return this.#choices.length > 0 || (this.#fields.length === 0 && Boolean(this.#state));
  }

  #values(): Record<string, string> {
    return Object.fromEntries(this.#fields.map(({ spec, field }) => [spec.id, field.value.trim()]));
  }

  #submit(choice?: DialogChoice) {
    if (this.#busy) return;
    const missing = this.#fields.find(({ spec, field }) => spec.required && !field.value.trim());
    if (missing) {
      this.#message = `${missing.spec.label} is required.`;
      this.#focus = this.#fields.indexOf(missing);
      return;
    }
    this.#busy = true;
    this.#error = undefined;
    this.#message = undefined;
    void Promise.resolve(this.options.onSubmit({ values: this.#values(), choice }))
      .catch(error => {
        this.#error = errorState(error);
      })
      .finally(() => {
        this.#busy = false;
        // The submission settled outside any input event, so the host must be told to repaint.
        this.options.onChange?.();
      });
  }

  /** True when the key was consumed. Everything is consumed: a dialog is modal. */
  handleKey(data: string): boolean {
    if (this.#busy) return true;
    if (isKey(data, 'escape')) {
      this.options.onCancel();
      return true;
    }
    if (this.#list()) {
      if (isKey(data, 'up')) this.#cursor = Math.max(0, this.#cursor - 1);
      else if (isKey(data, 'down')) this.#cursor = Math.min(this.#choices.length - 1, this.#cursor + 1);
      else if (isKey(data, 'enter')) {
        const choice = this.#choices[this.#cursor];
        if (choice) this.#submit(choice);
      }
      return true;
    }
    const buttons = this.#fields.length;
    if (isKey(data, 'tab') || isKey(data, 'down')) {
      this.#focus = Math.min(buttons + 1, this.#focus + 1);
      return true;
    }
    if (data === '\x1b[Z' || isKey(data, 'up')) {
      this.#focus = Math.max(0, this.#focus - 1);
      return true;
    }
    if (this.#focus >= buttons) {
      if (isKey(data, 'left')) this.#focus = Math.max(buttons, this.#focus - 1);
      else if (isKey(data, 'right')) this.#focus = Math.min(buttons + 1, this.#focus + 1);
      else if (isKey(data, 'enter')) {
        if (this.#focus === buttons) this.#submit();
        else this.options.onCancel();
      }
      return true;
    }
    this.#fields[this.#focus]?.field.handleKey(data);
    return true;
  }

  /** A click inside the box: focuses the field, chooses the row or presses the button it landed on. */
  click(row: number, col: number): void {
    if (this.#busy) return;
    const target = this.#targets[row];
    if (!target) return;
    if (target.kind === 'field') this.#focus = target.index;
    else if (target.kind === 'choice') {
      this.#cursor = target.index;
      const choice = this.#choices[target.index];
      if (choice) this.#submit(choice);
    } else if (col >= target.submit[0] && col < target.submit[1]) this.#submit();
    else if (col >= target.cancel[0] && col < target.cancel[1]) this.options.onCancel();
  }

  wheel(direction: number): void {
    if (this.#busy) return;
    if (this.#list()) this.#cursor = Math.max(0, Math.min(this.#choices.length - 1, this.#cursor + direction));
    else this.#focus = Math.max(0, Math.min(this.#fields.length + 1, this.#focus + direction));
  }

  /** The keys the dialog takes, for the footer under it. */
  get keys(): string {
    if (this.#busy) return 'Working…';
    return this.#list()
      ? '↑↓ select · Enter choose · Esc cancel'
      : 'Tab next · Shift+Tab back · Enter on a button · Esc cancel';
  }

  /** The box, ready to lay over the frame. Rows map to click targets until the next render. */
  render(theme: Theme, columns: number): { lines: string[]; width: number } {
    const width = Math.min(BOX, columns - 4);
    const inner = width - 4;
    this.#targets = [];
    const lines: string[] = [];
    const push = (text: string, target?: RowTarget) => {
      lines.push(
        paint('│ ', { color: theme.border }) + fitLine(text, inner, true) + paint(' │', { color: theme.border }),
      );
      this.#targets.push(target);
    };
    const title = ` ${safeText(this.options.title)} `;
    lines.push(
      paint('╭─', { color: theme.border }) +
        paint(title, { color: theme.text, bold: true }) +
        paint('─'.repeat(Math.max(0, width - 3 - visibleWidth(title))) + '╮', { color: theme.border }),
    );
    this.#targets.push(undefined);
    if (this.options.note)
      for (const line of wrap(paint(safeText(this.options.note), { color: theme.secondary }), inner)) push(line);
    if (this.options.note || this.#fields.length || this.#choices.length) push('');

    for (const [index, { spec, field }] of this.#fields.entries()) {
      const focused = !this.#busy && this.#focus === index;
      push(paint(spec.label, { color: focused ? theme.text : theme.muted }), { kind: 'field', index });
      push(paint('› ', { color: focused ? theme.accent : theme.muted }) + field.render(inner - 2, focused, theme), {
        kind: 'field',
        index,
      });
    }

    if (this.#list()) {
      const state = this.#state;
      if (state)
        for (const line of wrap(
          paint(`${stateLabels[state.kind]} · ${safeText(state.message)}`, {
            color: state.kind === 'loading' ? theme.muted : theme.error,
          }),
          inner,
        ))
          push(line);
      this.#choices.forEach((choice, index) => {
        const selected = index === this.#cursor;
        const mark = choice.current ? '▸' : ' ';
        const hint = choice.hint ? safeText(choice.hint) : '';
        if (selected) {
          // One paint for the whole row: nested resets would cut the shading off mid-row.
          const plain = `${mark} ${safeText(choice.label)}${hint ? `  ${hint}` : ''}`;
          push(paint(fitLine(plain, inner, true), { color: theme.text, background: theme.selectedBackground }), {
            kind: 'choice',
            index,
          });
        } else {
          const label = paint(`${mark} ${safeText(choice.label)}`, {
            color: choice.current ? theme.accent : theme.text,
            bold: choice.current,
          });
          const room = inner - visibleWidth(`${mark} ${safeText(choice.label)}`) - 2;
          const text = label + (hint && room > 3 ? '  ' + paint(fitLine(hint, room), { color: theme.muted }) : '');
          push(text, { kind: 'choice', index });
        }
      });
    } else {
      if (this.#message) push(paint(safeText(this.#message), { color: theme.warning }));
      if (this.#error)
        for (const line of wrap(
          paint(`${stateLabels[this.#error.kind]} · ${safeText(this.#error.message)}`, { color: theme.error }),
          inner,
        ))
          push(line);
      push('');
      if (this.#busy) push(paint('Working…', { color: theme.muted }));
      else {
        const submitLabel = `[ ${this.options.submitLabel ?? 'OK'} ]`;
        const cancelLabel = '[ Cancel ]';
        const buttons = this.#fields.length;
        const submit = paint(submitLabel, {
          color: this.#focus === buttons ? theme.accent : theme.text,
          bold: this.#focus === buttons,
        });
        const cancel = paint(cancelLabel, {
          color: this.#focus === buttons + 1 ? theme.accent : theme.muted,
          bold: this.#focus === buttons + 1,
        });
        // Columns are measured from the box's left border, matching click() input.
        const start = 2;
        push(`${submit}  ${cancel}`, {
          kind: 'buttons',
          submit: [start, start + submitLabel.length],
          cancel: [start + submitLabel.length + 2, start + submitLabel.length + 2 + cancelLabel.length],
        });
      }
    }
    lines.push(paint(`╰${'─'.repeat(width - 2)}╯`, { color: theme.border }));
    this.#targets.push(undefined);
    return { lines, width };
  }
}
