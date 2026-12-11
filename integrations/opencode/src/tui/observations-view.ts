import type { ScrollBoxRenderable } from '@opentui/core';
import { jsx } from '@opentui/solid/jsx-runtime';
import { createSignal, onCleanup, onMount } from 'solid-js';
import { DIALOG_INSET, DIALOG_MODE } from '../host/tui-host.js';
import type { Observations } from '../rpc.js';
import { LOADING, OBSERVATIONS_FAILED, recordLine } from '../ui/format.js';
import { dialogHeader, groupHeader, keyHint } from './dialog-parts.js';
import type { ObservationsProps } from './props.js';

type Field = 'observations' | 'currentTask' | 'suggestedResponse';

/** The sections the dialog shows, in order, with the record field each comes from. */
const SECTIONS: readonly { title: string; field: Field }[] = [
  { title: 'Observations', field: 'observations' },
  { title: 'Current task', field: 'currentTask' },
  { title: 'Suggested response', field: 'suggestedResponse' },
];

/** `/memory view`: what the model sees from memory, scrollable. */
export default function ObservationsDialog(props: ObservationsProps) {
  const context = props.context;
  /** The theme on the dialog surface. */
  const theme = () => context.theme.surface('dialog');
  const [record, setRecord] = createSignal<Observations>();
  const [failed, setFailed] = createSignal(false);
  const [height, setHeight] = createSignal(context.renderer.height);
  /** Follows the terminal height, which sets the scroll area's height. */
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

  /** Rows of the scroll area, and the distance page up and page down move. */
  const page = () => Math.max(3, Math.floor(height() * 0.6));
  /** A scroll command by a distance read when it runs. */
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

  /** The line shown instead of the sections, or an empty string when sections show. */
  const empty = () => {
    const value = record();
    if (failed()) return OBSERVATIONS_FAILED;
    if (value === undefined) return LOADING;
    return SECTIONS.some(section => value[section.field]) ? '' : 'Nothing observed yet.';
  };

  /** One titled section, hidden when the record has nothing for it. */
  const section = (title: string, field: Field) =>
    jsx('box', {
      get visible() {
        return Boolean(record()?.[field]);
      },
      children: [
        groupHeader(theme, title),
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
