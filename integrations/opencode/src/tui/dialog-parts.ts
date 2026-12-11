import type { Plugin } from '@opencode/plugin/tui';
import { TextAttributes } from '@opentui/core';
import { jsx } from '@opentui/solid/jsx-runtime';
import type { JSX } from 'solid-js';

// Pieces both plugin dialogs share, laid out as the host's dialogs (see DIALOG_INSET in
// src/host/tui-host.ts).

type Theme = () => Plugin.Context['theme'];

/** The dialog title in bold with a clickable `esc` on the right. */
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
        children: 'esc',
      }),
    ],
  });
}

/** A group header in the accent color, as the host's select dialog draws categories. */
export function groupHeader(theme: Theme, title: string): JSX.Element {
  return jsx('text', {
    attributes: TextAttributes.BOLD,
    get fg() {
      return theme().hue.accent[200];
    },
    children: title,
  });
}

/** A key hint: the key in the base color, then the action muted, like the host's prompt footer. */
export function keyHint(theme: Theme, key: string, action: string): JSX.Element {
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
