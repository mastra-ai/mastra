import type { RpcActivity } from '../rpc.js';
import {
  activityText,
  formatThreshold,
  formatTokens,
  modelSetting,
  statusLine,
  statusSummary as summary,
} from '../ui/format.js';
import type { OffHints, StatusLine } from '../ui/format.js';
import type { SessionView } from '../ui/view-state.js';

// The desktop part's wording of the shared status text in src/ui/format.ts, and the text only
// the pill, its menu and the settings page show. The desktop app has no `/memory` command, so
// the hints point at the pill's menu.

/** The desktop hints: the pill's menu. */
const HINTS: OffHints = {
  backlog: 'attach from the menu',
  error: 'error, see the menu',
  attach: 'Attach it from the menu to observe it in batches.',
};

/**
 * The pill of a session: the TUI footer's counter. Hidden while nothing has answered, so a pill
 * never flashes a guess, and on a server without the server part, as the TUI footer is.
 */
export function pillLine(view: SessionView | undefined): StatusLine {
  return statusLine(view, HINTS);
}

/** A one-line status summary at the top of the menu. */
export function statusSummary(view: SessionView | undefined): string {
  return summary(view, HINTS);
}

/** One line of pill text: `12.3/100k 12% observing`, or `memory: off (subagent)`. */
export function pillText(line: StatusLine): string {
  if (line.kind === 'hidden') return '';
  if (line.kind === 'off') return line.reason === undefined ? 'memory: off' : `memory: off (${line.reason})`;
  const parts = [line.counter];
  if (line.percent !== undefined) parts.push(`${line.percent}%`);
  if (line.label !== undefined) parts.push(line.label);
  return parts.join(' ');
}

/** Percent at which the pill turns to the warning tone, as the TUI footer does. */
export const HIGH_PERCENT = 90;

/** One threshold as the menu shows it: `12.3k of 60k`. */
export function thresholdUsage(used: number, threshold: number): string {
  return `${formatTokens(used)}k of ${formatThreshold(threshold)}`;
}

/** What to do about a failure entry: which agent's model to change. */
export function failureHint(entry: RpcActivity): string {
  return `To use another model, set ${modelSetting(entry.role)} in opencode.json.`;
}

/**
 * The toast for an activity entry, or undefined when the entry only goes to the menu. Activation
 * and failure toast, as in the TUI; observations, reflections and reverts do not.
 */
export function activityToast(
  entry: RpcActivity,
): { title: string; description: string; variant: 'default' | 'error' } | undefined {
  if (entry.kind === 'activation') return { title: 'Memory', description: activityText(entry), variant: 'default' };
  if (entry.kind === 'failure') {
    const text = activityText(entry).replace(/\.?$/, '.');
    return { title: 'Memory', description: `${text} ${failureHint(entry)}`, variant: 'error' };
  }
  return undefined;
}

/** The hint under the read-only models, naming the config keys that set them. */
export const MODEL_HINT = 'Set agents.observer.model and agents.reflector.model in opencode.json to change them.';

/** Said when `settings.get` failed for another reason than a missing server part. */
export const SETTINGS_FAILED = 'Could not load the settings.';

/** Said when the settings page's server has no server part. */
export const SETTINGS_NOT_INSTALLED =
  "Could not load the settings. Check that @mastra/opencode is in this project's plugins.";
