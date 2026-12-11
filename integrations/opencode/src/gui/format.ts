import {
  MAX_TOKENS,
  MIN_MESSAGE_TOKENS,
  MIN_OBSERVATION_TOKENS,
  messageTokensSchema,
  observationTokensSchema,
} from '../rpc.js';
import type { Observations, RpcActivity, RpcSessionActivity, RpcStatus, Settings } from '../rpc.js';
import type { SessionView } from './view-state.js';

// Text for the composer pill, its menu, the observations dialog and the settings page. Pure, so
// it runs under Vitest without the desktop app. The counter and wording match the TUI footer
// (src/tui/format.ts), which copies Mastra Code's status line; the two files should become one
// shared module once both parts are merged. Only the hints that name a TUI command differ.

/** Shown wherever something is still loading. */
export const LOADING = 'Loading...';

/** Said wherever the session's location has no server part. */
export const NOT_ON_SERVER = 'Memory is not on this server.';

/** Said when `status.get` failed for another reason than a missing server part. */
const STATUS_FAILED = 'Could not load the memory status.';

/** Said when `settings.get` failed for another reason than a missing server part. */
export const SETTINGS_FAILED = 'Could not load the settings.';

/** Said when the settings page's server has no server part. */
export const SETTINGS_NOT_INSTALLED =
  "Could not load the settings. Check that @mastra/opencode is in this project's plugins.";

/** Token count in thousands with one decimal and no unit: 12345 -> "12.3", 40000 -> "40". */
export function formatTokens(tokens: number): string {
  const value = Math.max(0, tokens);
  if (value === 0) return '0';
  const text = (value / 1000).toFixed(1);
  return text.endsWith('.0') ? text.slice(0, -2) : text;
}

/** A threshold with the `k` suffix: 100000 -> "100k", 2500 -> "2.5k". */
export function formatThreshold(tokens: number): string {
  return `${formatTokens(tokens)}k`;
}

/** Whole percent of capacity used, or undefined when there is no capacity to measure against. */
export function percentUsed(used: number, capacity: number): number | undefined {
  if (capacity <= 0) return undefined;
  return Math.round((Math.max(0, used) / capacity) * 100);
}

/** What memory is busy with, or undefined while idle. */
export function phaseLabel(phase: RpcStatus['phase']): string | undefined {
  if (phase === 'buffering') return 'buffering';
  if (phase === 'observing') return 'observing';
  if (phase === 'reflecting') return 'reflecting';
  return undefined;
}

/**
 * Why memory is off, in a few words for the pill. The desktop app has no `/memory` command, so
 * the backlog and error cases point at the pill's menu where the TUI names the command.
 */
export function offReason(status: RpcStatus | undefined): string | undefined {
  switch (status?.reason) {
    case 'child':
      return 'subagent';
    case 'backlog':
      return 'attach from the menu';
    case 'disabled':
      return 'disabled';
    case 'invalid-options':
      return 'fix plugin options';
    case 'error':
      return 'error, see the menu';
    default:
      return undefined;
  }
}

/**
 * Why memory is off, as a sentence for the menu, following the meaning of each reason in
 * `statusSchema`. For `invalid-options` and `error` the menu adds `lastError.message` below.
 */
export function offExplanation(status: RpcStatus): string {
  switch (status.reason) {
    case 'child':
      return 'Memory is off for subagent sessions. The parent session keeps the memory.';
    case 'backlog':
      return 'This session had too much history when memory first saw it. Attach it to observe it in batches.';
    case 'disabled':
      return 'Memory is off: enabled is false in the plugin options in opencode.json.';
    case 'invalid-options':
      return 'Memory is off: the plugin options in opencode.json are invalid. Fix them and save.';
    case 'error':
      return 'Memory is off: the plugin failed. The server log has the details.';
    default:
      return 'Memory is off for this session.';
  }
}

/** The pill's text, split so the view can pick an icon tone. */
export type PillLine =
  | { kind: 'hidden' }
  | { kind: 'off'; reason?: string }
  | {
      kind: 'on';
      /** `used/capacity`, such as `12.3/100k`. */
      counter: string;
      percent?: number;
      /** Phase or attach progress, such as `observing` or `attaching 2/5`. */
      label?: string;
      /** Buffered observations are waiting to be activated. */
      buffered: boolean;
    };

/**
 * The pill of a session. Used is pending message tokens plus observation tokens; capacity is the
 * two effective thresholds, so the counter fills up as both grow, as in Mastra Code. Hidden while
 * nothing has answered, so a pill never flashes a guess, and on a server without the server part,
 * as the TUI footer is.
 */
export function pillLine(view: SessionView | undefined): PillLine {
  if (view === undefined) return { kind: 'hidden' };
  const status = view.status;
  if (status === undefined) return { kind: 'hidden' };
  const attach = status.attach === undefined ? undefined : `attaching ${status.attach.done}/${status.attach.total}`;
  if (!status.managed && attach === undefined) {
    const reason = offReason(status);
    return reason === undefined ? { kind: 'off' } : { kind: 'off', reason };
  }
  const used = Math.max(0, status.pendingTokens) + Math.max(0, status.observationTokens);
  const capacity = Math.max(0, status.messageThreshold) + Math.max(0, status.observationThreshold);
  const percent = percentUsed(used, capacity);
  const label = attach ?? phaseLabel(status.phase);
  return {
    kind: 'on',
    counter: `${formatTokens(used)}/${formatThreshold(capacity)}`,
    ...(percent === undefined ? {} : { percent }),
    ...(label === undefined ? {} : { label }),
    buffered: status.bufferedChunks > 0,
  };
}

/** One line of pill text: `12.3/100k 12% observing`, or `memory: off (subagent)`. */
export function pillText(line: PillLine): string {
  if (line.kind === 'hidden') return '';
  if (line.kind === 'off') return line.reason === undefined ? 'memory: off' : `memory: off (${line.reason})`;
  const parts = [line.counter];
  if (line.percent !== undefined) parts.push(`${line.percent}%`);
  if (line.label !== undefined) parts.push(line.label);
  return parts.join(' ');
}

/** Percent at which the pill turns to the warning tone, as the TUI footer does. */
export const HIGH_PERCENT = 90;

/** Time since `at` in the largest whole unit: "now", "5m", "2h", "3d". */
export function relativeTime(at: number, now: number): string {
  const seconds = Math.floor((now - at) / 1000);
  if (seconds < 60) return 'now';
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h`;
  return `${Math.floor(hours / 24)}d`;
}

const ACTIVITY_FALLBACK: Record<RpcActivity['kind'], string> = {
  activation: 'Observations activated',
  observation: 'Messages observed',
  reflection: 'Observations reflected',
  failure: 'Memory failed',
  revert: 'Conversation reverted',
};

/** One activity entry's text: the server's own text, or a default for its kind when that is empty. */
export function activityText(entry: RpcActivity): string {
  const text = entry.text.replace(/\s+/g, ' ').trim();
  return text === '' ? ACTIVITY_FALLBACK[entry.kind] : text;
}

/** The newest `count` entries, newest first, as the menu lists them. */
export function recentActivity(activity: readonly RpcActivity[], count: number): RpcActivity[] {
  return activity.slice(-count).reverse();
}

/** A resolved `provider/model`, or a placeholder before the first Observer or Reflector call. */
export function modelText(model: string): string {
  return model === '' ? 'set on first use' : model;
}

/** The line under the observations dialog's title: size, reflection count and age. */
export function recordLine(record: Observations, now: number): string {
  const parts = [`${formatTokens(record.observationTokens)}k tokens`];
  if (record.generation > 0) parts.push(`reflected ${record.generation}x`);
  if (record.updatedAt !== undefined) {
    const age = relativeTime(record.updatedAt, now);
    parts.push(age === 'now' ? 'updated just now' : `updated ${age} ago`);
  }
  return parts.join(', ');
}

/** A one-line status summary at the top of the menu. */
export function statusSummary(view: SessionView | undefined): string {
  if (view === undefined || view.availability === 'loading') return LOADING;
  if (view.availability === 'unavailable') return NOT_ON_SERVER;
  const status = view.status;
  if (status === undefined) return STATUS_FAILED;
  if (!status.managed && status.attach === undefined) return offExplanation(status);
  const line = pillLine(view);
  if (line.kind !== 'on') return 'Memory is on.';
  const parts = [`${line.counter}${line.percent === undefined ? '' : ` ${line.percent}%`}`];
  parts.push(line.label ?? 'idle');
  if (line.buffered) {
    parts.push(`${status.bufferedChunks} ${status.bufferedChunks === 1 ? 'observation' : 'observations'} waiting`);
  }
  return `Memory is on: ${parts.join(', ')}`;
}

/** The `opencode.json` setting that picks the model of the role that failed; both when unknown. */
export function modelSetting(role: RpcActivity['role']): string {
  if (role === 'observer') return 'agents.observer.model';
  if (role === 'reflector') return 'agents.reflector.model';
  return 'agents.observer.model or agents.reflector.model';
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

/** The key that identifies one activity entry of one session, for {@link recentKeys}. */
export function activityKey(entry: RpcSessionActivity): string {
  return `${entry.sessionID}|${entry.at}|${entry.kind}|${entry.text}`;
}

/**
 * Remembers the last `limit` keys and reports whether a key is new. Every location that loaded the
 * server part forwards the same event, so one activation can reach the window several times; the
 * toast shows only for the first copy.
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

/** One threshold as the menu shows it: `12.3k of 60k`. */
export function thresholdUsage(used: number, threshold: number): string {
  return `${formatTokens(used)}k of ${formatThreshold(threshold)}`;
}

export type ThresholdKey = keyof Settings;

/** Row order and labels, worded as the TUI's `/memory` dialog and Mastra Code's `/om` settings. */
export const THRESHOLDS: readonly { key: ThresholdKey; title: string; description: string }[] = [
  {
    key: 'messageTokens',
    title: 'Messages before observation',
    description: 'Unobserved message tokens that start an observation.',
  },
  {
    key: 'observationTokens',
    title: 'Observations before reflection',
    description: 'Observation tokens that start a reflection.',
  },
];

const SCHEMAS = { messageTokens: messageTokensSchema, observationTokens: observationTokensSchema } as const;
const MINIMUM: Record<ThresholdKey, number> = {
  messageTokens: MIN_MESSAGE_TOKENS,
  observationTokens: MIN_OBSERVATION_TOKENS,
};

/** The smallest and largest value the server accepts for a threshold. */
export function thresholdBounds(key: ThresholdKey): { min: number; max: number } {
  return { min: MINIMUM[key], max: MAX_TOKENS };
}

/**
 * Reads a typed threshold. Accepts `60k`, `1.5k`, `60000` and `60,000`; a bare number under 1000
 * means thousands, as in Mastra Code, so `60` is 60,000. Bounds come from the RPC schema, so the
 * page never sends a value the server rejects.
 */
export function parseThreshold(key: ThresholdKey, input: string): { value: number } | { error: string } {
  const { min, max } = thresholdBounds(key);
  const range = `Enter a value from ${formatThreshold(min)} to ${formatThreshold(max)}, such as 60k.`;
  const text = input
    .trim()
    .toLowerCase()
    .replace(/[,_\s]/g, '');
  const match = /^(\d+(?:\.\d+)?)(k?)$/.exec(text);
  if (match === null) return { error: range };
  const number = Number(match[1]);
  const value = Math.round(match[2] === 'k' || number < 1000 ? number * 1000 : number);
  const parsed = SCHEMAS[key].safeParse(value);
  return parsed.success ? { value: parsed.data } : { error: range };
}

/** The hint under the read-only models, naming the config keys that set them. */
export const MODEL_HINT = 'Set agents.observer.model and agents.reflector.model in opencode.json to change them.';
