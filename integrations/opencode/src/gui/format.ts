import type { RpcActivity } from '../rpc.js';
import { statusLine, statusSummary as summary, toastText } from '../ui/format.js';
import type { OffHints, StatusLine } from '../ui/format.js';
import type { SessionView } from '../ui/view-state.js';

// The desktop has no `/memory` command, so the hints point at the pill's menu.
const HINTS: OffHints = {
  backlog: 'attach from the menu',
  error: 'error, see the menu',
  attach: 'Attach it from the menu to observe it in batches.',
};

export function pillLine(view: SessionView | undefined): StatusLine {
  return statusLine(view, HINTS);
}

export function statusSummary(view: SessionView | undefined): string {
  return summary(view, HINTS);
}

/** `2.6k/8k observing`, or `memory: off (subagent)`. */
export function pillText(line: StatusLine): string {
  if (line.kind === 'hidden') return '';
  if (line.kind === 'off') return line.reason === undefined ? 'memory: off' : `memory: off (${line.reason})`;
  return line.label === undefined ? line.counter : `${line.counter} ${line.label}`;
}

/** Where the pill turns to the warning tone, as the TUI footer does. */
export const HIGH_PERCENT = 90;

export function activityToast(
  entry: RpcActivity,
): { title: string; description: string; variant: 'default' | 'error' } | undefined {
  const toast = toastText(entry);
  return toast && { title: 'Memory', description: toast.text, variant: toast.error ? 'error' : 'default' };
}

/** The settings page is about this computer's server, not a project. */
export const PAGE_NOT_INSTALLED =
  "Memory is not installed on this computer's server. Add @mastra/opencode to the plugins in opencode.json.";
