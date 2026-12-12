import type { Plugin } from '@opencode/plugin/tui';
import { createEffect, createSignal, on, onCleanup } from 'solid-js';
import type { Accessor } from 'solid-js';
import type { Observations, RpcSessionActivity, Settings, SettingsView } from '../rpc.js';
import type { ThresholdKey } from '../ui/format.js';
import type { SessionView } from '../ui/view-state.js';
import type { StatusSource } from './status-source.js';

export interface FooterProps {
  context: Plugin.Context;
  source: StatusSource;
  /** Undefined on Home. */
  sessionID: () => string | undefined;
  onOpen(): void;
}

export interface SidebarProps {
  context: Plugin.Context;
  source: StatusSource;
  sessionID: () => string;
}

/** The newest activation or finished reflection of any session, with when it arrived. */
export type Notice = { entry: RpcSessionActivity; at: number } | undefined;

export interface NoticeProps {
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
      onCleanup(source.watch(id, next => setView(next)));
    }),
  );
  return view;
}
