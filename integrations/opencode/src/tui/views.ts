import type { Plugin } from '@opencode/plugin/tui';
import { TextAttributes } from '@opentui/core';
import { jsx } from '@opentui/solid/jsx-runtime';
import { createComponent, createEffect, createMemo, createSignal, Index, on, onCleanup } from 'solid-js';
import type { Accessor } from 'solid-js';
import type { Observations, RpcActivity, RpcSessionActivity, Settings, SettingsView } from '../rpc.js';
import { FOOTER_PREFIX, MEMORY, MEMORY_OFF, TUI_HINTS } from '../texts.js';
import { activityText, HIGH_PERCENT, recentActivity, relativeTime, statusLine } from '../ui/format.js';
import type { ThresholdKey } from '../ui/format.js';
import type { SessionView, StatusSource } from '../ui/status-source.js';

// The footer, sidebar and notice views and the props of every view. They import OpenTUI, so
// `install.ts` loads them only when first drawn inside the TUI.

interface FooterProps {
  context: Plugin.Context;
  source: StatusSource;
  /** Undefined on Home. */
  sessionID: () => string | undefined;
  onOpen(): void;
}

interface SidebarProps {
  context: Plugin.Context;
  source: StatusSource;
  sessionID: () => string;
}

/** The newest activation or finished reflection of any session, with when it arrived. */
export type Notice = { entry: RpcSessionActivity; at: number } | undefined;

interface NoticeProps {
  context: Plugin.Context;
  sessionID: () => string;
  notice: Accessor<Notice>;
}

export interface SettingsProps {
  context: Plugin.Context;
  source: StatusSource;
  /** Undefined on Home. */
  sessionID: string | undefined;
  focus?: ThresholdKey;
  load(): Promise<SettingsView>;
  save(patch: Partial<Settings>): Promise<SettingsView>;
  /** Prompts for a typed value, then reopens the dialog on that row. */
  custom(key: ThresholdKey, current: number): void;
  failure(what: string, error: unknown): void;
  /** Opens the observations view; undefined on Home. */
  view?(): void;
}

export interface ObservationsProps {
  context: Plugin.Context;
  load(): Promise<Observations>;
}

export function useSessionView(
  source: StatusSource,
  sessionID: () => string | undefined,
): Accessor<SessionView | undefined> {
  const [view, setView] = createSignal<SessionView>();
  createEffect(
    on(sessionID, id => {
      setView(undefined);
      if (id === undefined) return;
      // Runs before the next session's watch, so a switch never keeps the old session alive.
      // No directory: each fetch goes to the session's own location (`sessionCallOptions`).
      onCleanup(source.watch(id, '', next => setView(next)));
    }),
  );
  return view;
}

export function Footer(props: FooterProps) {
  const theme = () => props.context.theme;
  const view = useSessionView(props.source, props.sessionID);
  const line = createMemo(() => statusLine(view(), TUI_HINTS));

  // Empty text renders nothing, so unused parts need no `Show`.
  const part = (text: () => string, fg: () => unknown) =>
    jsx('span', {
      get style() {
        return { fg: fg() };
      },
      get children() {
        return text();
      },
    });

  const shown = () => {
    const current = line();
    return current.kind === 'on' ? current : undefined;
  };
  const off = () => {
    const current = line();
    return current.kind === 'off' ? current : undefined;
  };

  const reasonText = () => {
    const reason = off()?.reason;
    return reason === undefined ? '' : ` (${reason})`;
  };
  const labelText = () => {
    const label = shown()?.label;
    return label === undefined ? '' : ` ${label}`;
  };

  return jsx('box', {
    // Lets a render test tell "hidden" from "not loaded yet".
    id: 'mastra-om-footer',
    flexShrink: 0,
    get visible() {
      return line().kind !== 'hidden';
    },
    onMouseUp: () => props.onOpen(),
    children: jsx('text', {
      wrapMode: 'none',
      children: [
        part(
          () => (off() ? MEMORY_OFF : FOOTER_PREFIX),
          () => (off() ? theme().text.muted : theme().text.faint),
        ),
        part(reasonText, () => theme().text.faint),
        part(
          () => shown()?.counter ?? '',
          () => ((shown()?.percent ?? 0) >= HIGH_PERCENT ? theme().text.feedback.warning.base : theme().text.muted),
        ),
        // Mastra Code's mark for buffered work that activation will move out of the prompt.
        part(
          () => (shown()?.buffered ? ' ↓' : ''),
          () => theme().text.faint,
        ),
        part(labelText, () => theme().text.muted),
      ],
    }),
  });
}

const SIDEBAR_SHOWN = 5;
// Minutes are the smallest unit after "now".
const SIDEBAR_TICK = 30_000;

export function Sidebar(props: SidebarProps) {
  const theme = () => props.context.theme;
  const view = useSessionView(props.source, props.sessionID);
  const [now, setNow] = createSignal(Date.now());
  const timer = setInterval(() => setNow(Date.now()), SIDEBAR_TICK);
  onCleanup(() => clearInterval(timer));
  const entries = createMemo(() => recentActivity(view()?.activity ?? [], SIDEBAR_SHOWN));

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
        children: MEMORY,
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

// The host's default toast duration (tui/src/ui/toast.tsx).
const NOTICE_SHOWN_FOR = 5_000;

/** One muted line above the prompt for the session's newest activation or finished reflection. */
export function NoticeLine(props: NoticeProps) {
  // Another session's notice leaves this one's line alone.
  const own = createMemo<Notice>(previous => {
    const notice = props.notice();
    return notice?.entry.sessionID === props.sessionID() ? notice : previous;
  });
  const [expired, setExpired] = createSignal<Notice>();
  createEffect(
    on(own, notice => {
      if (notice === undefined) return;
      const timer = setTimeout(() => setExpired(notice), notice.at + NOTICE_SHOWN_FOR - Date.now());
      onCleanup(() => clearTimeout(timer));
    }),
  );
  const shown = () => {
    const notice = own();
    // A view mounted after the line expired, such as on a tab switch, must not show it again.
    const live = notice !== undefined && notice !== expired() && Date.now() < notice.at + NOTICE_SHOWN_FOR;
    return live && notice.entry.sessionID === props.sessionID() ? notice.entry : undefined;
  };
  return jsx('text', {
    wrapMode: 'none',
    // The transcript's rows indent their text by 3 (tui/src/routes/session/index.tsx, `paddingLeft={3}`).
    paddingLeft: 3,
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
