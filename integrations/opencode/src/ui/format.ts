import {
  AGENT_IDS,
  MAX_TOKENS,
  MIN_MESSAGE_TOKENS,
  MIN_OBSERVATION_TOKENS,
  messageTokensSchema,
  observationTokensSchema,
} from '../rpc.js';
import type { Observations, RpcActivity, RpcSessionActivity, RpcStatus, Settings } from '../rpc.js';
import type { SessionView } from './status-source.js';

// Text both UIs show.

export const LOADING = 'Loading...';

export const NOT_INSTALLED = 'Memory is not installed for this project. Add @mastra/opencode to its plugins.';

const STATUS_FAILED = 'Could not load the memory status.';

export const OBSERVATIONS_FAILED = 'Could not load the observations.';

export const SETTINGS_FAILED = 'Could not load the settings.';

export const SETTINGS_NOT_INSTALLED =
  "Could not load the settings. Check that @mastra/opencode is in this project's plugins.";

export const MODEL_HINT = `Set agents.${AGENT_IDS.observer}.model and agents.${AGENT_IDS.reflector}.model in opencode.json to change them.`;

/** 12345 -> "12.3", 40000 -> "40". */
export function formatTokens(tokens: number): string {
  const value = Math.max(0, tokens);
  if (value === 0) return '0';
  const text = (value / 1000).toFixed(1);
  return text.endsWith('.0') ? text.slice(0, -2) : text;
}

/** 100000 -> "100k", 0 -> "0", 40 -> "<0.1k". */
export function formatThreshold(tokens: number): string {
  const text = formatTokens(tokens);
  return text !== '0' ? `${text}k` : tokens > 0 ? '<0.1k' : '0';
}

function percentUsed(used: number, capacity: number): number | undefined {
  if (capacity <= 0) return undefined;
  return Math.round((Math.max(0, used) / capacity) * 100);
}

function phaseLabel(phase: RpcStatus['phase']): string | undefined {
  if (phase === 'buffering') return 'buffering';
  if (phase === 'observing') return 'observing';
  if (phase === 'reflecting') return 'reflecting';
  return undefined;
}

/** Where a UI words its own way to act: a slash command in the TUI, a menu on the desktop. */
interface OffHints {
  readonly backlog: string;
  readonly error: string;
  /** The sentence that tells how to attach a backlog session. */
  readonly attach: string;
}

export const TUI_HINTS: OffHints = {
  backlog: 'run /memory attach',
  error: 'error, see /memory',
  attach: 'Run /memory attach to observe it in batches.',
};

export const DESKTOP_HINTS: OffHints = {
  backlog: 'attach from the menu',
  error: 'error, see the menu',
  attach: 'Attach it from the menu to observe it in batches.',
};

/** Where the counter turns to the warning color, as Mastra Code's status line. */
export const HIGH_PERCENT = 90;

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

type StatusLine =
  | { kind: 'hidden' }
  | { kind: 'off'; reason?: string }
  | {
      kind: 'on';
      /** `2.6k/8k`: unobserved message tokens against the effective observation threshold. */
      counter: string;
      /** Of the observation threshold; only for the warning color, not shown. */
      percent?: number;
      /** Phase or attach progress, such as `attaching 2/5`. */
      label?: string;
      buffered: boolean;
    };

export function statusLine(view: SessionView | undefined, hints: OffHints): StatusLine {
  // Hidden without a server part: a line in every project without the plugin would be noise.
  if (view === undefined || view.availability === 'unavailable') return { kind: 'hidden' };
  const status = view.status;
  if (status === undefined) return { kind: 'hidden' };
  const attach = status.attach === undefined ? undefined : `attaching ${status.attach.done}/${status.attach.total}`;
  if (!status.managed && attach === undefined) {
    const reason = offReason(status, hints);
    return reason === undefined ? { kind: 'off' } : { kind: 'off', reason };
  }
  // Messages only: the sum with observations read as a share of the context window.
  const percent = percentUsed(status.pendingTokens, status.messageThreshold);
  const label = attach ?? phaseLabel(status.phase);
  return {
    kind: 'on',
    counter: `${formatThreshold(status.pendingTokens)}/${formatThreshold(status.messageThreshold)}`,
    ...(percent === undefined ? {} : { percent }),
    ...(label === undefined ? {} : { label }),
    buffered: status.bufferedChunks > 0,
  };
}

/** The desktop pill's text: `2.6k/8k observing`, or `memory: off (subagent)`. */
export function pillText(line: StatusLine): string {
  if (line.kind === 'hidden') return '';
  if (line.kind === 'off') return line.reason === undefined ? 'memory: off' : `memory: off (${line.reason})`;
  return line.label === undefined ? line.counter : `${line.counter} ${line.label}`;
}

export function statusSummary(view: SessionView | undefined, hints: OffHints): string {
  if (view === undefined || view.availability === 'loading') return LOADING;
  if (view.availability === 'unavailable') return NOT_INSTALLED;
  const status = view.status;
  if (status === undefined) return STATUS_FAILED;
  if (status.attach !== undefined) {
    return `Memory is reading this session's history in batches: ${status.attach.done} of ${status.attach.total} done.`;
  }
  if (!status.managed) return offExplanation(status, hints);
  const of = (used: number, threshold: number) => `${formatThreshold(used)} of ${formatThreshold(threshold)}`;
  return `Memory is on. Messages ${of(status.pendingTokens, status.messageThreshold)}, observations ${of(status.observationTokens, status.observationThreshold)}.`;
}

/** One sentence on what the phase means; undefined while memory is off or idle. */
export function phaseExplanation(view: SessionView | undefined): string | undefined {
  const status = view?.status;
  if (status === undefined || !status.managed) return undefined;
  if (status.phase === 'buffering') return 'Observations are being prepared in the background. Requests do not wait.';
  if (status.phase === 'observing') return 'The Observer is writing observations. Requests wait until it finishes.';
  if (status.phase === 'reflecting')
    return 'The Reflector is shortening the observations. Requests wait until it finishes.';
  if (status.bufferedChunks > 0) {
    return 'Prepared observations replace older messages when the messages reach the threshold.';
  }
  return undefined;
}

/** "now", "5m", "2h", "3d". */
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

export function activityText(entry: RpcActivity): string {
  const text = entry.text.replace(/\s+/g, ' ').trim();
  return text === '' ? ACTIVITY_FALLBACK[entry.kind] : text;
}

/** Newest first. */
export function recentActivity(activity: readonly RpcActivity[], count: number): RpcActivity[] {
  return activity.slice(-count).reverse();
}

function modelSetting(role: RpcActivity['role']): string {
  if (role !== undefined) return `agents.${AGENT_IDS[role]}.model`;
  return `agents.${AGENT_IDS.observer}.model or agents.${AGENT_IDS.reflector}.model`;
}

export function failureHint(role: RpcActivity['role']): string {
  return `To use another model, set ${modelSetting(role)} in opencode.json.`;
}

/** Activations toast only on the desktop, which has no line above the prompt (TUI: notice-view.ts). */
export function toastText(entry: RpcActivity): { text: string; error: boolean } | undefined {
  if (entry.kind === 'activation') return { text: activityText(entry), error: false };
  if (entry.kind !== 'failure') return undefined;
  return { text: `${activityText(entry).replace(/\.?$/, '.')} ${failureHint(entry.role)}`, error: true };
}

export function activityKey(entry: RpcSessionActivity): string {
  return `${entry.sessionID}\u0000${entry.at}\u0000${entry.kind}\u0000${entry.text}`;
}

/**
 * Whether a key is new among the last `limit`. Every location that loaded the server part
 * forwards each event (`register` in core/src/rpc.ts), so one activation can arrive several times.
 */
export function recentKeys(limit: number): { add(key: string): boolean } {
  const keys = new Set<string>();
  return {
    add(key) {
      if (keys.has(key)) return false;
      keys.add(key);
      const oldest = keys.values().next();
      if (keys.size > limit && !oldest.done) keys.delete(oldest.value);
      return true;
    },
  };
}

/** `provider/model#variant` from the server; OpenCode's variants are reasoning efforts. */
export function modelText(model: string): string {
  if (model === '') return 'not used yet';
  const [name, variant] = model.split('#');
  return variant === undefined || variant === 'none' ? (name ?? model) : `${name} (reasoning: ${variant})`;
}

export function recordLine(record: Observations, now: number): string {
  const parts = [`${formatThreshold(record.observationTokens)} tokens`];
  if (record.generation > 0) parts.push(`reflected ${record.generation}x`);
  if (record.updatedAt !== undefined) {
    const age = relativeTime(record.updatedAt, now);
    parts.push(age === 'now' ? 'updated just now' : `updated ${age} ago`);
  }
  return parts.join(', ');
}

export type ObservationPriority = 'high' | 'medium' | 'low';

const PRIORITIES: Record<string, ObservationPriority> = { '🔴': 'high', '🟡': 'medium', '🟢': 'low' };

export interface ObservationLine {
  /** `item` is a top-level observation, `step` a bullet under one; `text` is anything else, as is. */
  readonly kind: 'date' | 'item' | 'step' | 'text';
  /** 0 for a top-level observation, one more per two spaces of indent, at most 3. */
  readonly depth: number;
  /** From the engine's marker; each front end draws its own dot for it. */
  readonly priority?: ObservationPriority;
  /** `14:30`, from `(14:30)`. */
  readonly time?: string;
  readonly text: string;
}

// To be replaced by a shared observations parser in @mastra/memory once one exists.
export function observationLines(observations: string): ObservationLine[] {
  let date: string | undefined;
  return observations.split('\n').flatMap((raw): ObservationLine[] => {
    const indent = raw.length - raw.trimStart().length;
    const line = raw.trim();
    if (line === '') return [];
    if (line.startsWith('Date:')) {
      // Each observation group starts with its date, so groups of one day would repeat it.
      if (line === date) return [];
      date = line;
      return [{ kind: 'date', depth: 0, text: line.slice('Date:'.length).trim() }];
    }
    const depth = Math.min(3, Math.ceil(indent / 2));
    const content = /^[*-]\s+(.*)$/.exec(line)?.[1];
    if (content === undefined) return [{ kind: 'text', depth, text: line }];
    if (depth > 0) return [{ kind: 'step', depth, text: content.replace(/^->\s*/, '') }];
    // A priority marker and time such as `🔴 (14:30)`; an unknown marker stays in the text.
    const [matched, marker, time] = /^(?:(\S+)\s+)?\((\d{1,2}:\d{2})\)\s+/.exec(content) ?? [];
    const priority = marker === undefined ? undefined : PRIORITIES[marker];
    if (matched === undefined || time === undefined || (marker !== undefined && priority === undefined)) {
      return [{ kind: 'item', depth, text: content }];
    }
    return [{ kind: 'item', depth, ...(priority ? { priority } : {}), time, text: content.slice(matched.length) }];
  });
}

export type ThresholdKey = keyof Settings;

export interface ThresholdRow {
  readonly key: ThresholdKey;
  readonly title: string;
  readonly description: string;
}

/** Worded as in Mastra Code's `/om` settings. */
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

export function thresholdRow(key: ThresholdKey): ThresholdRow {
  return THRESHOLDS.find(row => row.key === key) ?? THRESHOLDS[0];
}

const PRESETS: Record<ThresholdKey, readonly number[]> = {
  messageTokens: [10_000, 20_000, 30_000, 40_000, 60_000, 80_000, 100_000, 150_000],
  observationTokens: [10_000, 20_000, 30_000, 40_000, 60_000, 80_000, 100_000, 150_000],
};

// Limits come from the RPC contract, so neither UI offers a value the server rejects.
const SCHEMAS = { messageTokens: messageTokensSchema, observationTokens: observationTokensSchema } as const;
const MINIMUM: Record<ThresholdKey, number> = {
  messageTokens: MIN_MESSAGE_TOKENS,
  observationTokens: MIN_OBSERVATION_TOKENS,
};

function thresholdBounds(key: ThresholdKey): { min: number; max: number } {
  return { min: MINIMUM[key], max: MAX_TOKENS };
}

/** The presets inside the bounds, plus the current value and the default, sorted. */
function thresholdPresets(key: ThresholdKey, current: number, fallback: number): number[] {
  const { min, max } = thresholdBounds(key);
  const values = new Set([...PRESETS[key], current, fallback].filter(value => value >= min && value <= max));
  return [...values].sort((a, b) => a - b);
}

/** A value outside the bounds moves to the nearest end, so one step always lands on a valid value. */
export function stepThreshold(key: ThresholdKey, current: number, fallback: number, direction: 1 | -1): number {
  const { min, max } = thresholdBounds(key);
  const presets = thresholdPresets(key, current, fallback);
  if (current > max) return presets.at(-1) ?? max;
  if (current < min) return presets[0] ?? min;
  const index = presets.indexOf(current);
  return presets[Math.min(presets.length - 1, Math.max(0, index + direction))] ?? current;
}

/** What to type, with the range the server accepts. */
export function thresholdHint(key: ThresholdKey): string {
  const { min, max } = thresholdBounds(key);
  return `Enter a whole number of tokens from ${min} to ${max}.`;
}

/** Only a plain whole number of tokens, such as `60000`. */
export function parseThreshold(key: ThresholdKey, input: string): { value: number } | { error: string } {
  const text = input.trim();
  const parsed = /^\d+$/.test(text) ? SCHEMAS[key].safeParse(Number(text)) : undefined;
  return parsed?.success ? { value: parsed.data } : { error: thresholdHint(key) };
}
