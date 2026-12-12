import type { KeymapCommand } from '@opencode/plugin/tui/context';
import { RGBA } from '@opentui/core';
import { jsx } from '@opentui/solid/jsx-runtime';
import { createSignal, onMount } from 'solid-js';
import type { SettingsView } from '../rpc.js';
import {
  CHANGED_HERE,
  KEY_HINTS,
  LOADING,
  MEMORY,
  MODEL_HINT,
  MODELS_HEADING,
  OPEN_SESSION_FOR_MEMORY,
  PER_SESSION,
  ROLE_TITLES,
  SAVE_FAILED,
  SETTINGS_COMMANDS,
  SETTINGS_FAILED,
  SETTINGS_NOT_INSTALLED,
  THRESHOLDS_HEADING,
  TUI_HINTS,
  UNAVAILABLE,
  forThisModel,
  roleLine,
  withNotes,
} from '../texts.js';
import {
  formatThreshold,
  modelText,
  phaseExplanation,
  statusSummary,
  stepThreshold,
  THRESHOLDS,
  thresholdRow,
} from '../ui/format.js';
import type { ThresholdKey } from '../ui/format.js';
import { serverMissing } from '../ui/rpc-client.js';
import { inertMessage } from './actions.js';
import { DIALOG_INSET, DIALOG_MODE, DIALOG_SELECT, dialogHeader, groupHeader, keyHint } from './dialog-parts.js';
import { useSessionView } from './views.js';
import type { SettingsProps } from './views.js';

const TRANSPARENT = RGBA.fromInts(0, 0, 0, 0);

export default function SettingsDialog(props: SettingsProps) {
  const context = props.context;
  const theme = () => context.theme.surface('dialog');
  const view = useSessionView(props.source, () => props.sessionID);
  const [settings, setSettings] = createSignal<SettingsView>();
  const [error, setError] = createSignal<string>();
  const [saving, setSaving] = createSignal(false);
  const [selected, setSelected] = createSignal<ThresholdKey>(props.focus ?? THRESHOLDS[0].key);

  onMount(() => {
    props.load().then(
      value => setSettings(value),
      // Only a missing server part points at the plugin list; a dropped connection does not.
      (cause: unknown) => setError(serverMissing(cause) ? SETTINGS_NOT_INSTALLED : SETTINGS_FAILED),
    );
  });

  const move = (delta: 1 | -1) => {
    const index = THRESHOLDS.findIndex(row => row.key === selected());
    const next = THRESHOLDS[(index + delta + THRESHOLDS.length) % THRESHOLDS.length];
    if (next !== undefined) setSelected(next.key);
  };

  // Ignored while a write is in progress.
  const change = async (direction: 1 | -1) => {
    const values = settings();
    if (values === undefined || saving()) return;
    const key = selected();
    const next = stepThreshold(key, values.values[key], values.defaults[key], direction);
    if (next === values.values[key]) return;
    setSaving(true);
    try {
      setSettings(await props.save({ [key]: next }));
    } catch (failure) {
      props.failure(SAVE_FAILED, failure);
    } finally {
      setSaving(false);
    }
  };

  const custom = () => {
    const values = settings();
    if (values === undefined) return;
    props.custom(selected(), values.values[selected()]);
  };

  const commands: KeymapCommand[] = [
    { id: DIALOG_SELECT.prev, title: SETTINGS_COMMANDS.previous, group: 'Dialog', run: () => move(-1) },
    { id: DIALOG_SELECT.next, title: SETTINGS_COMMANDS.next, group: 'Dialog', run: () => move(1) },
    { id: DIALOG_SELECT.submit, title: SETTINGS_COMMANDS.type, group: 'Dialog', run: custom },
    { bind: 'left', title: SETTINGS_COMMANDS.smaller, group: 'Dialog', run: () => void change(-1) },
    { bind: 'right', title: SETTINGS_COMMANDS.larger, group: 'Dialog', run: () => void change(1) },
    ...(props.view === undefined
      ? []
      : [{ bind: 'm', title: SETTINGS_COMMANDS.observations, group: 'Dialog', run: props.view }]),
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

  const inertNotice = () => {
    const value = view()?.status;
    return value === undefined ? undefined : inertMessage(value);
  };

  const status = jsx('box', {
    children: [
      muted(() => (props.sessionID === undefined ? OPEN_SESSION_FOR_MEMORY : statusSummary(view(), TUI_HINTS))),
      jsx('text', {
        wrapMode: 'word',
        get visible() {
          return props.sessionID !== undefined && phaseExplanation(view()) !== undefined;
        },
        get fg() {
          return theme().text.muted;
        },
        get children() {
          return phaseExplanation(view()) ?? '';
        },
      }),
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
    if (values === undefined) return error() === undefined ? LOADING : UNAVAILABLE;
    const value = values.values[key];
    const status = view()?.status;
    // The status carries the effective value after the context-window guard.
    const effective = key === 'messageTokens' ? status?.messageThreshold : status?.observationThreshold;
    const notes = [
      ...(value === values.defaults[key] ? [] : [CHANGED_HERE]),
      ...(effective !== undefined && effective > 0 && effective < value
        ? [forThisModel(formatThreshold(effective))]
        : []),
    ];
    return notes.length === 0 ? formatThreshold(value) : withNotes(formatThreshold(value), notes);
  };

  const row = (key: ThresholdKey, title: string) => {
    const active = () => selected() === key;
    const fg = () => (active() ? theme().text.action.primary.focused : theme().text.base);
    return jsx('box', {
      flexDirection: 'row',
      height: 1,
      flexShrink: 0,
      gap: 1,
      // The selection band spans the panel.
      marginLeft: -DIALOG_INSET,
      marginRight: -DIALOG_INSET,
      paddingLeft: DIALOG_INSET,
      paddingRight: DIALOG_INSET,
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
      groupHeader(theme, THRESHOLDS_HEADING),
      ...THRESHOLDS.map(item => row(item.key, item.title)),
      muted(() => error() ?? thresholdRow(selected()).description, { paddingTop: 1 }),
    ],
  });

  // Plain muted lines, so they do not read as rows the arrow keys can reach.
  const model = (role: 'observer' | 'reflector', title: string) =>
    muted(() => {
      // Models resolve per session, so Home has none to show.
      if (props.sessionID === undefined) return roleLine(title, PER_SESSION);
      const current = view();
      if (current === undefined || current.availability === 'loading') return roleLine(title, LOADING);
      const models = current.status?.models;
      return roleLine(title, models === undefined ? UNAVAILABLE : modelText(models[role]));
    });

  const models = jsx('box', {
    children: [
      groupHeader(theme, MODELS_HEADING),
      model('observer', ROLE_TITLES.observer),
      model('reflector', ROLE_TITLES.reflector),
      muted(() => MODEL_HINT),
    ],
  });

  const footer = jsx('box', {
    flexDirection: 'row',
    gap: 2,
    children: [
      keyHint(theme, KEY_HINTS.change),
      keyHint(theme, KEY_HINTS.type),
      ...(props.view === undefined ? [] : [keyHint(theme, KEY_HINTS.observations)]),
    ],
  });

  return jsx('box', {
    paddingLeft: DIALOG_INSET,
    paddingRight: DIALOG_INSET,
    paddingBottom: 1,
    gap: 1,
    children: [dialogHeader(context, theme, MEMORY), status, thresholds, models, footer],
  });
}
