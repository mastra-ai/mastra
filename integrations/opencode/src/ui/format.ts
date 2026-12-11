import {
  MAX_TOKENS,
  MIN_MESSAGE_TOKENS,
  MIN_OBSERVATION_TOKENS,
  messageTokensSchema,
  observationTokensSchema,
} from '../rpc.js';
import type { Observations, RpcActivity, RpcSessionActivity, RpcStatus, Settings } from '../rpc.js';
import type { SessionView } from './view-state.js';

// Text both UIs show: the TUI's footer, sidebar and dialogs, and the desktop pill, menu and
// settings page. Pure, so it runs under Vitest, and free of OpenTUI, Solid and `node:*`, so both
// bundles can load it. The counter copies Mastra Code's status line
// (mastracode/tui/src/tui/status-line.ts and components/om-progress.ts): used tokens with one
// decimal, capacity in whole thousands. Where the UIs word a hint differently (a slash command in
// the terminal, a menu action on the desktop), the caller passes it in as {@link OffHints}.

/** Shown wherever something is still loading. */
export const LOADING = 'Loading...';

/** Said wherever the session's location has no server part. */
export const NOT_INSTALLED = 'Memory is not installed for this project. Add @mastra/opencode to its plugins.';

/** Said when `status.get` failed for another reason than a missing server part. */
const STATUS_FAILED = 'Could not load the memory status.';

/** Said when `observations.get` failed for another reason than a missing server part. */
export const OBSERVATIONS_FAILED = 'Could not load the observations.';

/** Said when `settings.get` failed for another reason than a missing server part. */
export const SETTINGS_FAILED = 'Could not load the settings.';

/** Said when `settings.get` failed because the session's location has no server part. */
export const SETTINGS_NOT_INSTALLED =
  "Could not load the settings. Check that @mastra/opencode is in this project's plugins.";

/** The hint under the read-only models, naming the config keys that set them. */
export const MODEL_HINT = 'Set agents.observer.model and agents.reflector.model in opencode.json to change them.';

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
function percentUsed(used: number, capacity: number): number | undefined {
  if (capacity <= 0) return undefined;
  return Math.round((Math.max(0, used) / capacity) * 100);
}

/** What memory is busy with, or undefined while idle. */
function phaseLabel(phase: RpcStatus['phase']): string | undefined {
  if (phase === 'buffering') return 'buffering';
  if (phase === 'observing') return 'observing';
  if (phase === 'reflecting') return 'reflecting';
  return undefined;
}

/** The words a UI uses where it points at its own way to act. */
export interface OffHints {
  /** A few words for a backlog session in the footer or the pill, such as `run /memory attach`. */
  readonly backlog: string;
  /** A few words for an internal failure in the footer or the pill, such as `error, see /memory`. */
  readonly error: string;
  /** The sentence that tells how to attach a backlog session. */
  readonly attach: string;
}

/** Why memory is off, in a few words for the footer or the pill. */
function offReason(status: RpcStatus | undefined, hints: OffHints): string | undefined {
  switch (status?.reason) {
    case 'child':
      return 'subagent';
    case 'backlog':
      return hints.backlog;
    case 'disabled':
      return 'disabled';
    case 'invalid-options':
      return 'fix plugin options';
    case 'error':
      return hints.error;
    default:
      return undefined;
  }
}

/**
 * Why memory is off, as a sentence for the dialog or the menu, following the meaning of each
 * reason in `statusSchema`. For `invalid-options` and `error` the UI adds `lastError.message`.
 */
function offExplanation(status: RpcStatus, hints: OffHints): string {
  switch (status.reason) {
    case 'child':
      return 'Memory is off for subagent sessions. The parent session keeps the memory.';
    case 'backlog':
      return `This session had too much history when memory first saw it. ${hints.attach}`;
    case 'disabled':
      return 'Memory is off: the plugin options in opencode.json set enabled to false.';
    case 'invalid-options':
      return 'Memory is off: the plugin options in opencode.json are invalid. Fix them and save.';
    case 'error':
      return 'Memory is off: the plugin failed. The server log has the details.';
    default:
      return 'Memory is off for this session.';
  }
}

/** The status line of the footer or the pill, split so the view can style each part. */
export type StatusLine =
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
 * The status line of a session. Used is pending message tokens plus observation tokens; capacity
 * is the two effective thresholds, so the counter fills up as both grow, as in Mastra Code.
 */
export function statusLine(view: SessionView | undefined, hints: OffHints): StatusLine {
  // No server part means the plugin is not installed for that project; a line there would be
  // noise in every such project, so only the dialog or the menu explains it.
  if (view === undefined || view.availability === 'unavailable') return { kind: 'hidden' };
  const status = view.status;
  if (status === undefined) return { kind: 'hidden' };
  const attach = status.attach === undefined ? undefined : `attaching ${status.attach.done}/${status.attach.total}`;
  if (!status.managed && attach === undefined) {
    const reason = offReason(status, hints);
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

/** A one-line status summary for the dialog or the menu. */
export function statusSummary(view: SessionView | undefined, hints: OffHints): string {
  if (view === undefined || view.availability === 'loading') return LOADING;
  if (view.availability === 'unavailable') return NOT_INSTALLED;
  const status = view.status;
  if (status === undefined) return STATUS_FAILED;
  if (!status.managed && status.attach === undefined) return offExplanation(status, hints);
  const line = statusLine(view, hints);
  if (line.kind !== 'on') return 'Memory is on.';
  const parts = [`${line.counter}${line.percent === undefined ? '' : ` ${line.percent}%`}`];
  parts.push(line.label ?? 'idle');
  if (line.buffered) {
    parts.push(`${status.bufferedChunks} ${status.bufferedChunks === 1 ? 'observation' : 'observations'} waiting`);
  }
  return `Memory is on: ${parts.join(', ')}`;
}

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
  fork: 'Session forked',
};

/** One activity entry's text: the server's own text, or a default for its kind when that is empty. */
export function activityText(entry: RpcActivity): string {
  const text = entry.text.replace(/\s+/g, ' ').trim();
  return text === '' ? ACTIVITY_FALLBACK[entry.kind] : text;
}

/** The newest `count` entries, newest first, as the sidebar and the menu list them. */
export function recentActivity(activity: readonly RpcActivity[], count: number): RpcActivity[] {
  return activity.slice(-count).reverse();
}

/** The `opencode.json` setting that picks the model of the role that failed; both when unknown. */
function modelSetting(role: RpcActivity['role']): string {
  if (role === 'observer') return 'agents.observer.model';
  if (role === 'reflector') return 'agents.reflector.model';
  return 'agents.observer.model or agents.reflector.model';
}

/** What to do after a failure entry: change the model of the agent that failed. */
export function failureHint(role: RpcActivity['role']): string {
  return `To use another model, set ${modelSetting(role)} in opencode.json.`;
}

/** The key that identifies one activity entry of one session, for {@link recentKeys}. */
export function activityKey(entry: RpcSessionActivity): string {
  return `${entry.sessionID}\u0000${entry.at}\u0000${entry.kind}\u0000${entry.text}`;
}

/**
 * Remembers the last `limit` keys and reports whether a key is new. The server part's runtime is
 * process-wide and every location that loaded it forwards each event, because the host delivers
 * an RPC event only to subscribers of the emitting location (see src/host/rpc.ts on the server
 * side). One activation can reach a UI several times; the toast shows only for the first copy.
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

/** A resolved `provider/model`, or a placeholder before the first Observer or Reflector call. */
export function modelText(model: string): string {
  return model === '' ? 'set on first use' : model;
}

/** The line under the observations view: size, reflection count and age of the observations. */
export function recordLine(record: Observations, now: number): string {
  const parts = [`${formatTokens(record.observationTokens)}k tokens`];
  if (record.generation > 0) parts.push(`reflected ${record.generation}x`);
  if (record.updatedAt !== undefined) {
    const age = relativeTime(record.updatedAt, now);
    parts.push(age === 'now' ? 'updated just now' : `updated ${age} ago`);
  }
  return parts.join(', ');
}

// The two editable thresholds. Limits come from the RPC contract, so neither UI offers a value
// the server rejects.

export type ThresholdKey = keyof Settings;

export interface ThresholdRow {
  readonly key: ThresholdKey;
  readonly title: string;
  readonly description: string;
}

/** Row order and labels, worded as in Mastra Code's `/om` settings. */
export const THRESHOLDS = [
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
] as const satisfies readonly [ThresholdRow, ThresholdRow];

/** The row a key names; every key has one. */
export function thresholdRow(key: ThresholdKey): ThresholdRow {
  return THRESHOLDS.find(row => row.key === key) ?? THRESHOLDS[0];
}

/** How to type a value, for the prompt. Mastra Code reads bare numbers under 500 as thousands. */
export const THRESHOLD_INPUT_HINT = '60k or 60000; a bare number under 500 counts as thousands.';

const PRESETS: Record<ThresholdKey, readonly number[]> = {
  messageTokens: [10_000, 20_000, 30_000, 40_000, 60_000, 80_000, 100_000, 150_000],
  observationTokens: [10_000, 20_000, 30_000, 40_000, 60_000, 80_000, 100_000, 150_000],
};

const SCHEMAS = { messageTokens: messageTokensSchema, observationTokens: observationTokensSchema } as const;
const MINIMUM: Record<ThresholdKey, number> = {
  messageTokens: MIN_MESSAGE_TOKENS,
  observationTokens: MIN_OBSERVATION_TOKENS,
};

/** The smallest and largest value the server accepts for a threshold. */
export function thresholdBounds(key: ThresholdKey): { min: number; max: number } {
  return { min: MINIMUM[key], max: MAX_TOKENS };
}

/** A limit as the user reads it: 5000 -> "5k", 1000000 -> "1M". */
function formatLimit(tokens: number): string {
  return tokens >= 1_000_000 && tokens % 1_000_000 === 0 ? `${tokens / 1_000_000}M` : formatThreshold(tokens);
}

/**
 * The values left and right step through: the presets inside the bounds, plus the current value
 * and the option default, so neither disappears from the cycle.
 */
export function thresholdPresets(key: ThresholdKey, current: number, fallback: number): number[] {
  const { min, max } = thresholdBounds(key);
  const values = new Set([...PRESETS[key], current, fallback].filter(value => value >= min && value <= max));
  return [...values].sort((a, b) => a - b);
}

/**
 * The next preset in `direction` from `current`, stopping at both ends. A value outside the
 * bounds, such as one stored before the limits changed, moves to the nearest end whichever way
 * the user steps, so the first step always lands on a value the server accepts.
 */
export function stepThreshold(key: ThresholdKey, current: number, fallback: number, direction: 1 | -1): number {
  const { min, max } = thresholdBounds(key);
  const presets = thresholdPresets(key, current, fallback);
  if (current > max) return presets.at(-1) ?? max;
  if (current < min) return presets[0] ?? min;
  const index = presets.indexOf(current);
  return presets[Math.min(presets.length - 1, Math.max(0, index + direction))] ?? current;
}

/**
 * Reads a typed threshold. Accepts `60k`, `1.5k`, `60000` and `60,000`; a bare number under 500
 * means thousands, as in Mastra Code (mastracode/tui/src/tui/components/om-settings.ts), so `60`
 * is 60,000.
 */
export function parseThreshold(key: ThresholdKey, input: string): { value: number } | { error: string } {
  const { min, max } = thresholdBounds(key);
  const range = `Enter a value from ${formatLimit(min)} to ${formatLimit(max)}, such as 60k.`;
  const text = input.trim().toLowerCase().replace(/[,_\s]/g, '');
  const match = /^(\d+(?:\.\d+)?)(k?)$/.exec(text);
  if (match === null) return { error: range };
  const number = Number(match[1]);
  const value = Math.round(match[2] === 'k' || number < 500 ? number * 1000 : number);
  const parsed = SCHEMAS[key].safeParse(value);
  return parsed.success ? { value: parsed.data } : { error: range };
}
