import type { ScrollBoxRenderable } from '@opentui/core';
import { jsx } from '@opentui/solid/jsx-runtime';
import { createSignal, onCleanup, onMount } from 'solid-js';
import { DIALOG_INSET, DIALOG_MODE } from '../host/tui-host.js';
import type { Observations } from '../rpc.js';
import { LOADING, OBSERVATIONS_FAILED, observationLines, recordLine } from '../ui/format.js';
import type { ObservationLine } from '../ui/format.js';
import { dialogHeader, groupHeader, keyHint } from './dialog-parts.js';
import type { ObservationsProps } from './props.js';

type Field = 'observations' | 'currentTask' | 'suggestedResponse';

const SECTIONS: readonly { title: string; field: Field }[] = [
  { title: 'Observations', field: 'observations' },
  { title: 'Current task', field: 'currentTask' },
  { title: 'Suggested response', field: 'suggestedResponse' },
];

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
      ...['up', 'k'].map(bind => ({ bind, title: 'Scroll up', group: 'Dialog', run: by(() => -1) })),
      ...['down', 'j'].map(bind => ({ bind, title: 'Scroll down', group: 'Dialog', run: by(() => 1) })),
      { bind: 'pageup', title: 'Previous page', group: 'Dialog', run: by(() => -page()) },
      { bind: 'pagedown', title: 'Next page', group: 'Dialog', run: by(() => page()) },
      { bind: 'home', title: 'Scroll to top', group: 'Dialog', run: () => scroll?.scrollTo(0) },
      { bind: 'end', title: 'Scroll to bottom', group: 'Dialog', run: () => scroll?.scrollTo(scroll.scrollHeight) },
    ],
  }));

  const empty = () => {
    const value = record();
    if (failed()) return OBSERVATIONS_FAILED;
    if (value === undefined) return LOADING;
    return SECTIONS.some(section => value[section.field]) ? '' : 'Nothing observed yet.';
  };

  const text = (content: string, fg: () => unknown, extra: Record<string, unknown> = {}) =>
    jsx('text', {
      wrapMode: 'word',
      ...extra,
      get fg() {
        return fg();
      },
      children: content,
    });

  // A row per line: the lead stays put while the text wraps under itself.
  const line = (item: ObservationLine) =>
    item.kind === 'date'
      ? text(item.text, () => theme().text.muted, { paddingTop: 1 })
      : jsx('box', {
          flexDirection: 'row',
          gap: 1,
          paddingLeft: item.depth * 2,
          children: [
            ...(item.lead === '' ? [] : [text(item.lead, () => theme().text.muted, { flexShrink: 0 })]),
            text(item.text, () => theme().text.base, { flexGrow: 1, flexShrink: 1 }),
          ],
        });

  const section = (title: string, field: Field) =>
    jsx('box', {
      get visible() {
        return Boolean(record()?.[field]);
      },
      children: [
        groupHeader(theme, title),
        jsx('box', {
          get children() {
            const value = record()?.[field]?.trim() ?? '';
            return field === 'observations' ? observationLines(value).map(line) : text(value, () => theme().text.base);
          },
        }),
      ],
    });

  return jsx('box', {
    paddingLeft: DIALOG_INSET,
    paddingRight: DIALOG_INSET,
    paddingBottom: 1,
    gap: 1,
    children: [
      dialogHeader(context, theme, 'Memory observations'),
      jsx('scrollbox', {
        ref: (value: ScrollBoxRenderable) => {
          scroll = value;
        },
        get maxHeight() {
          return page();
        },
        contentOptions: { minHeight: 0 },
        scrollbarOptions: { visible: false },
        children: jsx('box', {
          gap: 1,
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
            ...SECTIONS.map(item => section(item.title, item.field)),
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
          keyHint(theme, 'up/down', 'scroll'),
        ],
      }),
    ],
  });
}
