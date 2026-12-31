import type { ScrollBoxRenderable } from '@opentui/core';
import { jsx } from '@opentui/solid/jsx-runtime';
import { createSignal, onCleanup, onMount } from 'solid-js';
import type { Observations } from '../rpc.js';
import * as texts from '../texts.js';
import { observationLines, recordLine } from '../ui/format.js';
import type { ObservationLine, ObservationPriority } from '../ui/format.js';
import { DIALOG_INSET, DIALOG_MODE, dialogHeader, keyHint } from './dialog-parts.js';
import type { ObservationsProps } from './views.js';

type Field = 'observations' | 'currentTask' | 'suggestedResponse';

const FIELDS: readonly Field[] = ['observations', 'currentTask', 'suggestedResponse'];

export default function ObservationsDialog(props: ObservationsProps) {
  const context = props.context;
  const theme = () => context.theme.surface('dialog');
  const [record, setRecord] = createSignal<Observations>();
  const [failed, setFailed] = createSignal(false);
  const [height, setHeight] = createSignal(context.renderer.height);
  const onResize = () => setHeight(context.renderer.height);
  context.renderer.on('resize', onResize);
  onCleanup(() => context.renderer.off('resize', onResize));
  let scroll: ScrollBoxRenderable | undefined;

  onMount(() => {
    props.load().then(
      value => setRecord(value),
      () => setFailed(true),
    );
  });

  const page = () => Math.max(3, Math.floor(height() * 0.6));
  const by = (delta: () => number) => () => scroll?.scrollBy(delta());
  context.keymap.layer(() => ({
    mode: DIALOG_MODE,
    commands: [
      ...['up', 'k'].map(bind => ({ bind, title: texts.SCROLL_COMMANDS.up, group: 'Dialog', run: by(() => -1) })),
      ...['down', 'j'].map(bind => ({ bind, title: texts.SCROLL_COMMANDS.down, group: 'Dialog', run: by(() => 1) })),
      { bind: 'pageup', title: texts.SCROLL_COMMANDS.pageUp, group: 'Dialog', run: by(() => -page()) },
      { bind: 'pagedown', title: texts.SCROLL_COMMANDS.pageDown, group: 'Dialog', run: by(() => page()) },
      { bind: 'home', title: texts.SCROLL_COMMANDS.top, group: 'Dialog', run: () => scroll?.scrollTo(0) },
      {
        bind: 'end',
        title: texts.SCROLL_COMMANDS.bottom,
        group: 'Dialog',
        run: () => scroll?.scrollTo(scroll.scrollHeight),
      },
    ],
  }));

  const empty = () => {
    const value = record();
    if (failed()) return texts.OBSERVATIONS_FAILED;
    if (value === undefined) return texts.LOADING;
    return FIELDS.some(field => value[field]) ? '' : texts.NOTHING_OBSERVED;
  };

  const text = (content: unknown, fg: () => unknown, extra: Record<string, unknown> = {}) =>
    jsx('text', {
      wrapMode: 'word',
      ...extra,
      get fg() {
        return fg();
      },
      children: content,
    });
  const muted = () => theme().text.muted;

  const dot = (priority: ObservationPriority) => {
    const feedback = theme().text.feedback;
    if (priority === 'done') return theme().text.muted;
    return { high: feedback.error, medium: feedback.warning, low: feedback.success }[priority].base;
  };

  // A row per line: the dot or `-` stays put and the text, time included, wraps two columns in.
  const line = (item: ObservationLine, index: number) => {
    if (item.kind === 'date') return text(item.text, muted, { paddingTop: index === 0 ? 0 : 1 });
    // An item without a priority keeps the dot's column, so every item's text lines up.
    const glyph = item.priority === 'done' ? '✓' : item.priority ? '●' : undefined;
    const lead = glyph ?? (item.kind === 'step' ? '-' : item.kind === 'text' ? '' : ' ');
    const time = item.time === undefined ? [] : [jsx('span', { style: { fg: muted() }, children: `${item.time} ` })];
    return jsx('box', {
      flexDirection: 'row',
      gap: 1,
      paddingLeft: item.depth * 2,
      children: [
        ...(lead === '' ? [] : [text(lead, () => (item.priority ? dot(item.priority) : muted()), { flexShrink: 0 })]),
        text([...time, item.text], () => theme().text.base, { flexGrow: 1, flexShrink: 1 }),
      ],
    });
  };

  // Secondary to the observations: a muted label each, the text indented under it.
  const section = (title: string, field: Exclude<Field, 'observations'>) =>
    jsx('box', {
      get visible() {
        return Boolean(record()?.[field]);
      },
      get children() {
        return [text(title, muted), text(record()?.[field]?.trim() ?? '', () => theme().text.base, { paddingLeft: 2 })];
      },
    });

  return jsx('box', {
    paddingLeft: DIALOG_INSET,
    paddingRight: DIALOG_INSET,
    paddingBottom: 1,
    gap: 1,
    children: [
      dialogHeader(context, theme, texts.OBSERVATIONS_TITLE),
      jsx('scrollbox', {
        ref: (value: ScrollBoxRenderable) => {
          scroll = value;
        },
        // The dialog is centred, so it can take the whole height but its header, footer and padding.
        get maxHeight() {
          return Math.max(3, height() - 8);
        },
        contentOptions: { minHeight: 0 },
        scrollbarOptions: { visible: false },
        children: jsx('box', {
          children: [
            jsx('text', {
              get visible() {
                return empty() !== '';
              },
              get fg() {
                return theme().text.muted;
              },
              get children() {
                return empty();
              },
            }),
            jsx('box', {
              get children() {
                return observationLines(record()?.observations?.trim() ?? '').map(line);
              },
            }),
            jsx('box', {
              get visible() {
                return Boolean(record()?.currentTask || record()?.suggestedResponse);
              },
              paddingTop: 1,
              gap: 1,
              children: [
                section(texts.CURRENT_TASK, 'currentTask'),
                section(texts.SUGGESTED_RESPONSE, 'suggestedResponse'),
              ],
            }),
          ],
        }),
      }),
      jsx('box', {
        flexDirection: 'row',
        justifyContent: 'space-between',
        children: [
          jsx('text', {
            wrapMode: 'none',
            get fg() {
              return theme().text.muted;
            },
            get children() {
              const value = record();
              return value === undefined ? ' ' : recordLine(value, Date.now());
            },
          }),
          keyHint(theme, texts.KEY_HINTS.scroll),
        ],
      }),
    ],
  });
}
