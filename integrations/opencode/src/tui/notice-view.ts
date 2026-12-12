import { jsx } from '@opentui/solid/jsx-runtime';
import { createEffect, createMemo, createSignal, on, onCleanup } from 'solid-js';
import { activityText } from '../ui/format.js';
import type { Notice, NoticeProps } from './props.js';

// The host's default toast duration (packages/tui/src/ui/toast.tsx:171).
const SHOWN_FOR = 5_000;

/** One muted line above the prompt for the session's newest activation or finished reflection. */
export default function NoticeLine(props: NoticeProps) {
  // Another session's notice leaves this one's line alone.
  const own = createMemo<Notice>(previous => {
    const notice = props.notice();
    return notice?.entry.sessionID === props.sessionID() ? notice : previous;
  });
  const [expired, setExpired] = createSignal<Notice>();
  createEffect(
    on(own, notice => {
      if (notice === undefined) return;
      const timer = setTimeout(() => setExpired(notice), notice.at + SHOWN_FOR - Date.now());
      onCleanup(() => clearTimeout(timer));
    }),
  );
  const shown = () => {
    const notice = own();
    // A view mounted after the line expired, such as on a tab switch, must not show it again.
    const live = notice !== undefined && notice !== expired() && Date.now() < notice.at + SHOWN_FOR;
    return live && notice.entry.sessionID === props.sessionID() ? notice.entry : undefined;
  };
  return jsx('text', {
    wrapMode: 'none',
    get visible() {
      return shown() !== undefined;
    },
    get fg() {
      return props.context.theme.text.muted;
    },
    get children() {
      const entry = shown();
      return entry === undefined ? '' : activityText(entry);
    },
  });
}
