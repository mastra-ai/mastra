import type { Plugin } from '@opencode/plugin/tui';
import { createEffect, createSignal, on, onCleanup } from 'solid-js';
import type { Accessor } from 'solid-js';
import type { Observations, Settings, SettingsView } from '../rpc.js';
import type { ThresholdKey } from '../ui/format.js';
import type { SessionView } from '../ui/view-state.js';
import type { StatusSource } from './status-source.js';

// What each lazily loaded view receives from install.ts, and the one reactive helper they share.

export interface FooterProps {
  context: Plugin.Context;
  source: StatusSource;
  /** Reactive: the slot input changes when the user switches sessions; undefined on Home. */
  sessionID: () => string | undefined;
  /** Opens the `/memory` dialog when the indicator is clicked. */
  onOpen(): void;
}

export interface SidebarProps {
  context: Plugin.Context;
  source: StatusSource;
  sessionID: () => string;
}

export interface SettingsProps {
  context: Plugin.Context;
  source: StatusSource;
  /** Session whose status and models the dialog shows; undefined on Home. */
  sessionID: string | undefined;
  /** Row selected first. */
  focus?: ThresholdKey;
  load(): Promise<SettingsView>;
  /** Saves thresholds and refreshes the session's status. */
  save(patch: Partial<Settings>): Promise<SettingsView>;
  /** Asks for a typed value, then reopens the dialog on that row. */
  custom(key: ThresholdKey, current: number): void;
  /** Shows an error toast with the server's message. */
  failure(what: string, error: unknown): void;
}

export interface ObservationsProps {
  context: Plugin.Context;
  load(): Promise<Observations>;
}

/** The view of the session `sessionID` names, following it as it changes. */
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
