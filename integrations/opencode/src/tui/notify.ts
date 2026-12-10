import type { RpcActivity, RpcStatus } from '../rpc.js';
import { activityText } from './format.js';

// Which memory events become toasts, and their text. Observations and reverts only show in the
// sidebar: buffered observations finish every few turns and a toast for each would be noise.

export const TOAST_TITLE = 'Memory';

/** How long info toasts stay, in milliseconds. */
const BRIEF = 3_000;

export interface ToastText {
  title: string;
  message: string;
  variant: 'info' | 'error';
  duration?: number;
}

/**
 * Which role a failure came from. Activity entries carry no role, so the server's text decides;
 * anything that does not name the Reflector is treated as an Observer failure.
 */
export function failedRole(text: string): 'observer' | 'reflector' {
  return /reflect/i.test(text) ? 'reflector' : 'observer';
}

/** The toast for an activity entry, or undefined when the entry only goes to the sidebar. */
export function activityToast(entry: RpcActivity): ToastText | undefined {
  if (entry.kind === 'activation' || entry.kind === 'reflection') {
    return { title: TOAST_TITLE, message: activityText(entry), variant: 'info', duration: BRIEF };
  }
  if (entry.kind === 'failure') {
    const text = activityText(entry).replace(/\.?$/, '.');
    const role = failedRole(entry.text);
    return {
      title: TOAST_TITLE,
      message: `${text} To use another model, set agents.${role}.model in opencode.json.`,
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

/** Names the first invalid option, as `path: message`, for the toast the TUI shows on start. */
export function optionsProblem(error: unknown): string {
  const issues = (error as { issues?: unknown } | undefined)?.issues;
  const issue = Array.isArray(issues) ? (issues[0] as { path?: unknown; message?: unknown } | undefined) : undefined;
  if (issue !== undefined && typeof issue.message === 'string') {
    const path = Array.isArray(issue.path) ? issue.path.join('.') : '';
    return `${path === '' ? 'options' : path}: ${issue.message}`;
  }
  return 'invalid options';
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
