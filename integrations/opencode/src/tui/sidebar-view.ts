import { TextAttributes } from '@opentui/core';
import { jsx } from '@opentui/solid/jsx-runtime';
import { createComponent, createMemo, createSignal, Index, onCleanup } from 'solid-js';
import type { RpcActivity } from '../rpc.js';
import { activityText, recentActivity, relativeTime } from '../ui/format.js';
import type { SidebarProps } from './props.js';
import { useSessionView } from './props.js';

/** Entries the section lists; older ones stay in the dialog's history only. */
const SHOWN = 5;
/** How often relative times move on. Minutes are the smallest unit after "now". */
const TICK = 30_000;

/**
 * The session's last memory events in the sidebar, newest first, with relative times. Hidden
 * until there is something to list.
 */
export default function Sidebar(props: SidebarProps) {
  /** The host theme; a getter so a theme switch recolors the section. */
  const theme = () => props.context.theme;
  const view = useSessionView(props.source, props.sessionID);
  const [now, setNow] = createSignal(Date.now());
  const timer = setInterval(() => setNow(Date.now()), TICK);
  onCleanup(() => clearInterval(timer));
  const entries = createMemo(() => recentActivity(view()?.activity ?? [], SHOWN));

  /** One entry: the time, muted, then the text; failures in the error color. */
  const row = (entry: () => RpcActivity) =>
    jsx('text', {
      wrapMode: 'word',
      children: [
        jsx('span', {
          get style() {
            return { fg: theme().text.muted };
          },
          get children() {
            return relativeTime(entry().at, now()).padEnd(4);
          },
        }),
        jsx('span', {
          get style() {
            return {
              fg: entry().kind === 'failure' ? theme().text.feedback.error.base : theme().text.base,
            };
          },
          get children() {
            return activityText(entry());
          },
        }),
      ],
    });

  return jsx('box', {
    // Lets a test tell a hidden section from one whose module has not loaded yet.
    id: 'mastra-om-sidebar',
    flexShrink: 0,
    get visible() {
      return entries().length > 0;
    },
    children: [
      jsx('text', {
        attributes: TextAttributes.BOLD,
        get fg() {
          return theme().text.base;
        },
        children: 'Memory',
      }),
      createComponent(Index, {
        get each() {
          return entries();
        },
        children: row,
      }),
    ],
  });
}
