import type { ScrollBoxRenderable } from '@opentui/core';
import { TextAttributes } from '@opentui/core';
import { jsx } from '@opentui/solid/jsx-runtime';
import { createSignal, onCleanup, onMount } from 'solid-js';
import { DIALOG_MODE } from '../host/tui-host.js';
import type { Observations } from '../rpc.js';
import { recordLine } from './format.js';
import type { ObservationsProps } from './props.js';

const INSET = 3;

/** The sections the dialog shows, in order, with the record field each comes from. */
const SECTIONS: readonly { title: string; field: 'observations' | 'currentTask' | 'suggestedResponse' }[] = [
  { title: 'Observations', field: 'observations' },
  { title: 'Current task', field: 'currentTask' },
  { title: 'Suggested response', field: 'suggestedResponse' },
];

/** `/memory view`: what the model sees from memory, scrollable. */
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
    if (failed()) return 'Could not load the observations.';
    if (value === undefined) return 'Loading';
    return SECTIONS.some(section => value[section.field]) ? '' : 'Nothing observed yet.';
  };

  const section = (title: string, field: (typeof SECTIONS)[number]['field']) =>
    jsx('box', {
      get visible() {
        return Boolean(record()?.[field]);
      },
      children: [
        jsx('text', {
          attributes: TextAttributes.BOLD,
          get fg() {
            return theme().hue.accent[200];
          },
          children: title,
        }),
        jsx('text', {
          wrapMode: 'word',
          get fg() {
            return theme().text.base;
          },
          get children() {
            return record()?.[field]?.trim() ?? '';
          },
        }),
      ],
    });

  return jsx('box', {
    paddingLeft: INSET,
    paddingRight: INSET,
    paddingBottom: 1,
    gap: 1,
    children: [
      jsx('box', {
        flexDirection: 'row',
        justifyContent: 'space-between',
        children: [
          jsx('text', {
            attributes: TextAttributes.BOLD,
            get fg() {
              return theme().text.base;
            },
            children: 'Memory observations',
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
      }),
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
      jsx('text', {
        wrapMode: 'none',
        get fg() {
          return theme().text.muted;
        },
        get children() {
          const value = record();
          return value === undefined ? ' ' : `${recordLine(value, Date.now())}  up/down scroll`;
        },
      }),
    ],
  });
}
