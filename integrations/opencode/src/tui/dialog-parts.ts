import type { Plugin } from '@opencode/plugin/tui';
import { TextAttributes } from '@opentui/core';
import { jsx } from '@opentui/solid/jsx-runtime';
import type { JSX } from 'solid-js';
import * as texts from '../texts.js';

type Theme = () => Plugin.Context['theme'];

/** The mode every host dialog pushes (tui/src/ui/dialog.tsx). */
export const DIALOG_MODE = 'modal';

/** The host dialog's horizontal padding (tui/src/ui/dialog.tsx). */
export const DIALOG_INSET = 3;

/** The host's select dialog ids, so user keybinds apply (tui/src/ui/dialog-select.tsx). */
export const DIALOG_SELECT = {
  prev: 'dialog.select.prev',
  next: 'dialog.select.next',
  submit: 'dialog.select.submit',
} as const;

export function dialogHeader(context: Plugin.Context, theme: Theme, title: string): JSX.Element {
  return jsx('box', {
    flexDirection: 'row',
    justifyContent: 'space-between',
    children: [
      jsx('text', {
        attributes: TextAttributes.BOLD,
        get fg() {
          return theme().text.base;
        },
        children: title,
      }),
      jsx('text', {
        flexShrink: 0,
        get fg() {
          return theme().text.muted;
        },
        onMouseUp: () => context.ui.dialog.clear(),
        children: texts.ESC,
      }),
    ],
  });
}

export function groupHeader(theme: Theme, title: string): JSX.Element {
  return jsx('text', {
    attributes: TextAttributes.BOLD,
    get fg() {
      return theme().hue.accent[200];
    },
    children: title,
  });
}

export function keyHint(theme: Theme, { key, action }: { key: string; action: string }): JSX.Element {
  return jsx('text', {
    wrapMode: 'none',
    children: [
      jsx('span', {
        get style() {
          return { fg: theme().text.base };
        },
        children: key,
      }),
      jsx('span', {
        get style() {
          return { fg: theme().text.muted };
        },
        children: ` ${action}`,
      }),
    ],
  });
}
