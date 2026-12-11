import { z } from 'zod';
import { describeOptionsError } from '../config.js';
import type { RpcActivity, RpcStatus } from '../rpc.js';
import { activityText } from './format.js';

// Which memory events become toasts, and their text. The plan asks for activation and failure
// toasts only; observations, reflections and reverts show in the sidebar.

export const TOAST_TITLE = 'Memory';

/** How long info toasts stay, in milliseconds. */
const BRIEF = 3_000;

export interface ToastText {
  title: string;
  message: string;
  variant: 'info' | 'error';
  duration?: number;
}

/** The `opencode.json` setting that picks the model of the role that failed; both when unknown. */
function modelSetting(role: RpcActivity['role']): string {
  if (role === 'observer') return 'agents.observer.model';
  if (role === 'reflector') return 'agents.reflector.model';
  return 'agents.observer.model or agents.reflector.model';
}

/** The toast for an activity entry, or undefined when the entry only goes to the sidebar. */
export function activityToast(entry: RpcActivity): ToastText | undefined {
  if (entry.kind === 'activation') {
    return { title: TOAST_TITLE, message: activityText(entry), variant: 'info', duration: BRIEF };
  }
  if (entry.kind === 'failure') {
    const text = activityText(entry).replace(/\.?$/, '.');
    return {
      title: TOAST_TITLE,
      message: `${text} To use another model, set ${modelSetting(entry.role)} in opencode.json.`,
      variant: 'error',
    };
  }
  return undefined;
}

/**
 * The message of a server part that runs inert, such as with invalid options or a database that
 * failed to open. It answers with `managed: false`, a reason, and the message in `lastError`.
 * Subagent and backlog sessions are off by design, so their reason never counts.
 */
export function inertMessage(status: RpcStatus): string | undefined {
  if (status.managed || status.lastError === undefined) return undefined;
  if (status.reason === 'child' || status.reason === 'backlog') return undefined;
  return status.lastError.message;
}

/**
 * The toast the TUI shows on start when its own parse of the plugin options fails. It words the
 * problem with the server's `describeOptionsError`, so it matches the `lastError` the inert server
 * part reports for the same options.
 */
export function optionsToast(error: unknown): string {
  return offToast(error instanceof z.ZodError ? describeOptionsError(error) : 'The plugin options are invalid');
}

/** `Memory is off. <message>.`, the one wording for every toast about an inert server part. */
export function offToast(message: string): string {
  return `Memory is off. ${message.trim().replace(/\.?$/, '.')}`;
}

/**
 * Whether an event of `sessionRoot` should toast: only for the session family on screen or in an
 * open tab. Events from sessions this terminal does not show would interrupt for nothing.
 */
export function shouldToast(
  sessionRoot: string,
  routeRoot: string | undefined,
  tabRoots: readonly string[],
): boolean {
  return sessionRoot === routeRoot || tabRoots.includes(sessionRoot);
}

/**
 * Remembers the last `limit` keys and reports whether a key is new. The server part's runtime is
 * process-wide and every location that loaded it forwards each event, because the host delivers
 * an RPC event only to subscribers of the emitting location (see src/host/rpc.ts on the server
 * side, which cites packages/core/src/rpc.ts:69-104 and packages/core/src/bus.ts:727-782 of
 * OpenCode at @opencode/plugin 2.5.1). One activation can reach the TUI several times; the toast
 * shows only for the first copy.
 */
export function recentKeys(limit: number): { add(key: string): boolean } {
  const keys = new Set<string>();
  return {
    /** Adds the key; false when it was already among the recent ones. */
    add(key) {
      if (keys.has(key)) return false;
      keys.add(key);
      // A Set iterates in insertion order, so the first key is the oldest.
      const oldest = keys.values().next();
      if (keys.size > limit && !oldest.done) keys.delete(oldest.value);
      return true;
    },
  };
}

/** The key that identifies one activity entry of one session, for {@link recentKeys}. */
export function activityKey(entry: RpcActivity & { sessionID: string }): string {
  return `${entry.sessionID}\u0000${entry.at}\u0000${entry.kind}\u0000${entry.text}`;
}
