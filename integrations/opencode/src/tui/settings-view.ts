import type { KeymapCommand } from '@opencode/plugin/tui/context';
import { RGBA, TextAttributes } from '@opentui/core';
import { jsx } from '@opentui/solid/jsx-runtime';
import { createSignal, onMount } from 'solid-js';
import { DIALOG_MODE, DIALOG_SELECT } from '../host/tui-host.js';
import type { SettingsView } from '../rpc.js';
import { formatThreshold, modelText, statusSummary } from './format.js';
import { inertMessage } from './notify.js';
import type { SettingsProps } from './props.js';
import { useSessionView } from './props.js';
import { stepThreshold, THRESHOLDS } from './thresholds.js';
import type { ThresholdKey } from './thresholds.js';

// Laid out like the host's own dialogs (packages/tui/src/ui/dialog-select.tsx in OpenCode): side
// padding of 3, a bold title with `esc`, accent group headers, the selected row on the action
// background, values right-aligned.

const INSET = 3;
const TRANSPARENT = RGBA.fromInts(0, 0, 0, 0);
const MODEL_HINT = 'Set agents.observer.model and agents.reflector.model in opencode.json to change them.';

/** The `/memory` dialog: session status, the two thresholds and the resolved models. */
export default function SettingsDialog(props: SettingsProps) {
  const context = props.context;
  const theme = () => context.theme.surface('dialog');
  const view = useSessionView(props.source, () => props.sessionID);
  const [settings, setSettings] = createSignal<SettingsView>();
  const [error, setError] = createSignal<string>();
  const [saving, setSaving] = createSignal(false);
  const [selected, setSelected] = createSignal<ThresholdKey>(props.focus ?? 'messageTokens');

  onMount(() => {
    props.load().then(
      value => setSettings(value),
      () => setError('Settings are unavailable. Is the plugin enabled on this server?'),
    );
  });

  const current = () => THRESHOLDS.find(row => row.key === selected()) ?? THRESHOLDS[0]!;
  const move = (delta: 1 | -1) => {
    const index = THRESHOLDS.findIndex(row => row.key === selected());
    const next = THRESHOLDS[(index + delta + THRESHOLDS.length) % THRESHOLDS.length];
    if (next !== undefined) setSelected(next.key);
  };

  /** Steps the selected threshold to the next preset. Changes wait for a write in progress. */
  const change = async (direction: 1 | -1) => {
    const values = settings();
    if (values === undefined || saving()) return;
    const key = selected();
    const next = stepThreshold(key, values.values[key], values.defaults[key], direction);
    if (next === values.values[key]) return;
    setSaving(true);
    try {
      setSettings(await props.save({ [key]: next }));
    } catch {
      context.ui.toast.show({ message: 'Could not save the setting.', variant: 'error' });
    } finally {
      setSaving(false);
    }
  };

  /** Enter: ask for a typed value. */
  const custom = () => {
    const values = settings();
    if (values === undefined) return;
    props.custom(selected(), values.values[selected()]);
  };

  // The host's select dialog ids, so the user's own keys for them apply here too.
  const commands: KeymapCommand[] = [
    { id: DIALOG_SELECT.prev, title: 'Previous setting', group: 'Dialog', run: () => move(-1) },
    { id: DIALOG_SELECT.next, title: 'Next setting', group: 'Dialog', run: () => move(1) },
    { id: DIALOG_SELECT.submit, title: 'Type a value', group: 'Dialog', run: custom },
    { bind: 'left', title: 'Smaller value', group: 'Memory', run: () => void change(-1) },
    { bind: 'right', title: 'Larger value', group: 'Memory', run: () => void change(1) },
  ];
  // Created in the component, so the keys go away when the dialog closes.
  context.keymap.layer(() => ({ mode: DIALOG_MODE, commands }));

  const muted = (text: () => string, extra: Record<string, unknown> = {}) =>
    jsx('text', {
      wrapMode: 'word',
      ...extra,
      get fg() {
        return theme().text.muted;
      },
      get children() {
        return text();
      },
    });

  const group = (title: string) =>
    jsx('text', {
      attributes: TextAttributes.BOLD,
      get fg() {
        return theme().hue.accent[200];
      },
      children: title,
    });

  const header = jsx('box', {
    flexDirection: 'row',
    justifyContent: 'space-between',
    children: [
      jsx('text', {
        attributes: TextAttributes.BOLD,
        get fg() {
          return theme().text.base;
        },
        children: 'Memory',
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

  /** The inert server part's message, such as which option is invalid. */
  const inertNotice = () => {
    const value = view()?.status;
    return value === undefined ? undefined : inertMessage(value);
  };

  const status = jsx('box', {
    children: [
      muted(() => (props.sessionID === undefined ? 'Open a session to see its memory.' : statusSummary(view()))),
      jsx('text', {
        wrapMode: 'word',
        get visible() {
          return inertNotice() !== undefined;
        },
        get fg() {
          return theme().text.feedback.error.base;
        },
        get children() {
          return inertNotice() ?? '';
        },
      }),
    ],
  });

  const display = (key: ThresholdKey) => {
    const values = settings();
    if (values === undefined) return error() === undefined ? '...' : 'unavailable';
    const value = values.values[key];
    return value === values.defaults[key] ? `${formatThreshold(value)} (default)` : formatThreshold(value);
  };

  const row = (key: ThresholdKey, title: string) => {
    const active = () => selected() === key;
    const fg = () => (active() ? theme().text.action.primary.focused : theme().text.base);
    return jsx('box', {
      id: `mastra-om-setting-${key}`,
      flexDirection: 'row',
      height: 1,
      flexShrink: 0,
      gap: 1,
      // Bleeds into the side padding so the selection band spans the panel.
      marginLeft: -INSET,
      marginRight: -INSET,
      paddingLeft: INSET,
      paddingRight: INSET,
      get backgroundColor() {
        return active() ? theme().background.action.primary.focused : TRANSPARENT;
      },
      onMouseDown: () => setSelected(key),
      onMouseUp: () => custom(),
      children: [
        jsx('text', {
          flexGrow: 1,
          flexShrink: 1,
          wrapMode: 'none',
          get fg() {
            return fg();
          },
          children: title,
        }),
        jsx('text', {
          flexShrink: 0,
          wrapMode: 'none',
          get fg() {
            return active() ? fg() : theme().text.muted;
          },
          get children() {
            return display(key);
          },
        }),
      ],
    });
  };

  const thresholds = jsx('box', {
    children: [
      group('Thresholds'),
      ...THRESHOLDS.map(item => row(item.key, item.title)),
      muted(() => error() ?? current().description, { paddingTop: 1 }),
    ],
  });

  const model = (role: 'observer' | 'reflector', title: string) =>
    jsx('box', {
      flexDirection: 'row',
      gap: 1,
      children: [
        jsx('text', {
          flexGrow: 1,
          wrapMode: 'none',
          get fg() {
            return theme().text.base;
          },
          children: title,
        }),
        jsx('text', {
          flexShrink: 0,
          wrapMode: 'none',
          get fg() {
            return theme().text.muted;
          },
          get children() {
            const models = view()?.status?.models;
            return models === undefined ? '...' : modelText(models[role]);
          },
        }),
      ],
    });

  const models = jsx('box', {
    children: [group('Models'), model('observer', 'Observer'), model('reflector', 'Reflector'), muted(() => MODEL_HINT)],
  });

  /** Key first in the base color, then the action muted, like the host's prompt footer. */
  const hint = (key: string, title: string) =>
    jsx('text', {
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
          children: ` ${title}`,
        }),
      ],
    });

  const footer = jsx('box', {
    flexDirection: 'row',
    gap: 2,
    children: [hint('left/right', 'change'), hint('enter', 'type a value')],
  });

  return jsx('box', {
    paddingLeft: INSET,
    paddingRight: INSET,
    paddingBottom: 1,
    gap: 1,
    children: [header, status, thresholds, models, footer],
  });
}
