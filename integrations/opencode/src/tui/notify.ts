import { z } from 'zod';
import { describeOptionsError } from '../config.js';
import type { RpcActivity, RpcStatus } from '../rpc.js';
import { toastText } from '../ui/format.js';

export const TOAST_TITLE = 'Memory';

interface ToastText {
  title: string;
  message: string;
  variant: 'error';
}

/** Failures only; activations show as a line above the prompt (notice-view.ts). */
export function activityToast(entry: RpcActivity): ToastText | undefined {
  const toast = toastText(entry);
  return toast?.error ? { title: TOAST_TITLE, message: toast.text, variant: 'error' } : undefined;
}

/** An inert server part's `lastError`; subagent and backlog sessions are off by design. */
export function inertMessage(status: RpcStatus): string | undefined {
  if (status.managed || status.lastError === undefined) return undefined;
  if (status.reason === 'child' || status.reason === 'backlog') return undefined;
  return status.lastError.message;
}

/** Worded with the server's `describeOptionsError`, so it matches the inert part's `lastError`. */
export function optionsToast(error: unknown): string {
  return offToast(error instanceof z.ZodError ? describeOptionsError(error) : 'The plugin options are invalid');
}

export function offToast(message: string): string {
  return `Memory is off. ${message.trim().replace(/\.?$/, '.')}`;
}

/** Only the session family on screen or in an open tab toasts. */
export function shouldToast(sessionRoot: string, routeRoot: string | undefined, tabRoots: readonly string[]): boolean {
  return sessionRoot === routeRoot || tabRoots.includes(sessionRoot);
}
