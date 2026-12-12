import { TextAttributes } from '@opentui/core';
import { jsx } from '@opentui/solid/jsx-runtime';
import { createComponent, createMemo, createSignal, Index, onCleanup } from 'solid-js';
import type { RpcActivity } from '../rpc.js';
import { activityText, recentActivity, relativeTime } from '../ui/format.js';
import type { SidebarProps } from './props.js';
import { useSessionView } from './props.js';

const SHOWN = 5;
// Minutes are the smallest unit after "now".
const TICK = 30_000;

export default function Sidebar(props: SidebarProps) {
  const theme = () => props.context.theme;
  const view = useSessionView(props.source, props.sessionID);
  const [now, setNow] = createSignal(Date.now());
  const timer = setInterval(() => setNow(Date.now()), TICK);
  onCleanup(() => clearInterval(timer));
  const entries = createMemo(() => recentActivity(view()?.activity ?? [], SHOWN));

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
