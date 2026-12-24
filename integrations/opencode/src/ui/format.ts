import {
  isRatio,
  MAX_TOKENS,
  MIN_MESSAGE_TOKENS,
  MIN_OBSERVATION_TOKENS,
  messageTokensSchema,
  observationTokensSchema,
} from '../rpc.js';
import type { Observations, RpcActivity, RpcSessionActivity, RpcStatus, Settings, SettingsView } from '../rpc.js';
import * as texts from '../texts.js';
import type { SessionView } from './status-source.js';

/** 12345 -> "12.3", 40000 -> "40". */
export function formatTokens(tokens: number): string {
  const value = Math.max(0, tokens);
  if (value === 0) return '0';
  const text = (value / 1000).toFixed(1);
  return text.endsWith('.0') ? text.slice(0, -2) : text;
}

/** 100000 -> "100k", 0 -> "0", 40 -> "<0.1k". */
function formatThreshold(tokens: number): string {
  const text = formatTokens(tokens);
  return text !== '0' ? `${text}k` : tokens > 0 ? '<0.1k' : '0';
}

/** A setting as the dialogs show it: tokens, or a share of the window. */
export function formatSetting(value: number): string {
  return isRatio(value) ? texts.ofWindow(Math.round(value * 100)) : formatThreshold(value);
}

function percentUsed(used: number, capacity: number): number | undefined {
  if (capacity <= 0) return undefined;
  return Math.round((Math.max(0, used) / capacity) * 100);
}

/** Where the counter turns to the warning color, as Mastra Code's status line. */
export const HIGH_PERCENT = 90;

function offReason(status: RpcStatus | undefined, hints: texts.OffHints): string | undefined {
  switch (status?.reason) {
    case 'child':
      return texts.OFF_REASONS.child;
    case 'backlog':
      return hints.backlog;
    case 'detached':
      return hints.detached;
    case 'disabled':
      return texts.OFF_REASONS.disabled;
    case 'invalid-options':
      return texts.OFF_REASONS.invalidOptions;
    case 'error':
      return hints.error;
    default:
      return undefined;
  }
}

function offExplanation(reason: NonNullable<RpcStatus['reason']>, hints: texts.OffHints): string {
  switch (reason) {
    case 'child':
      return texts.OFF_EXPLANATIONS.child;
    case 'backlog':
      return texts.OFF_EXPLANATIONS.backlog(hints.attach);
    case 'detached':
      return texts.OFF_EXPLANATIONS.detached(hints.attach);
    case 'disabled':
      return texts.OFF_EXPLANATIONS.disabled;
    case 'invalid-options':
      return texts.OFF_EXPLANATIONS.invalidOptions;
    case 'error':
      return texts.OFF_EXPLANATIONS.error;
  }
}

type StatusLine =
  | { kind: 'hidden' }
  | { kind: 'off'; reason?: string }
  | {
      kind: 'on';
      /** `2.6k/8k`: unobserved message tokens against the effective observation threshold; none until a hook recorded it. */
      counter?: string;
      /** Of the observation threshold; only for the warning color, not shown. */
      percent?: number;
      /** Phase or attach progress, such as `attaching 2/5`. */
      label?: string;
      buffered: boolean;
    };

export function statusLine(view: SessionView | undefined, hints: texts.OffHints): StatusLine {
  // Hidden without a server part: a line in every project without the plugin would be noise.
  if (view === undefined || view.availability === 'unavailable') return { kind: 'hidden' };
  const status = view.status;
  if (status === undefined) return { kind: 'hidden' };
  const attach =
    status.attach === undefined ? undefined : texts.attachingLabel(status.attach.done, status.attach.total);
  // Before its first decision a session has no reason yet and shows as on, without a counter.
  if (!status.managed && status.reason !== undefined && attach === undefined) {
    const reason = offReason(status, hints);
    return reason === undefined ? { kind: 'off' } : { kind: 'off', reason };
  }
  // Messages only: the sum with observations read as a share of the context window.
  const threshold = status.messageThreshold;
  const percent = threshold === undefined ? undefined : percentUsed(status.pendingTokens, threshold);
  const label = attach ?? (status.phase === 'idle' ? undefined : status.phase);
  return {
    kind: 'on',
    ...(threshold === undefined
      ? {}
      : { counter: `${formatThreshold(status.pendingTokens)}/${formatThreshold(threshold)}` }),
    ...(percent === undefined ? {} : { percent }),
    ...(label === undefined ? {} : { label }),
    buffered: status.bufferedChunks > 0,
  };
}

/** The desktop pill's text: `2.6k/8k observing`, or `memory: off (subagent)`. */
export function pillText(line: StatusLine): string {
  if (line.kind === 'hidden') return '';
  if (line.kind === 'off') return line.reason === undefined ? texts.MEMORY_OFF : texts.memoryOff(line.reason);
  const counter = line.counter ?? texts.MEMORY_LABEL;
  return line.label === undefined ? counter : `${counter} ${line.label}`;
}

export function statusSummary(view: SessionView | undefined, hints: texts.OffHints): string {
  if (view === undefined || view.availability === 'loading') return texts.LOADING;
  if (view.availability === 'unavailable') return texts.NOT_INSTALLED;
  if (view.availability === 'mismatch') return texts.VERSIONS_DIFFER;
  const status = view.status;
  if (status === undefined) return texts.STATUS_FAILED;
  if (status.attach !== undefined) return texts.readingHistory(status.attach.done, status.attach.total);
  if (!status.managed) return status.reason === undefined ? texts.UNDECIDED : offExplanation(status.reason, hints);
  if (status.messageThreshold === undefined || status.observationThreshold === undefined) return texts.MEMORY_ON;
  const of = (used: number, threshold: number) => texts.usageOf(formatThreshold(used), formatThreshold(threshold));
  return texts.memoryOn(
    of(status.pendingTokens, status.messageThreshold),
    of(status.observationTokens, status.observationThreshold),
  );
}

/** One sentence on what the phase means; undefined while memory is off or idle. */
export function phaseExplanation(view: SessionView | undefined): string | undefined {
  const status = view?.status;
  if (status === undefined || !status.managed) return undefined;
  if (status.phase !== 'idle') return texts.PHASE_EXPLANATIONS[status.phase];
  return status.bufferedChunks > 0 ? texts.PHASE_EXPLANATIONS.prepared : undefined;
}

/** "now", "5m", "2h", "3d". */
export function relativeTime(at: number, now: number): string {
  const seconds = Math.floor((now - at) / 1000);
  if (seconds < 60) return texts.AGE_NOW;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h`;
  return `${Math.floor(hours / 24)}d`;
}

export function activityText(entry: RpcActivity): string {
  const text = entry.text.replace(/\s+/g, ' ').trim();
  return text === '' ? texts.ACTIVITY_FALLBACK[entry.kind] : text;
}

/** Newest first. */
export function recentActivity(activity: readonly RpcActivity[], count: number): RpcActivity[] {
  return activity.slice(-count).reverse();
}

/** Activations toast only on the desktop, which has no line above the prompt (TUI: notice-view.ts). */
export function toastText(entry: RpcActivity): { text: string; error: boolean } | undefined {
  if (entry.kind === 'activation') return { text: activityText(entry), error: false };
  if (entry.kind !== 'failure') return undefined;
  return { text: `${activityText(entry).replace(/\.?$/, '.')} ${texts.failureHint(entry.role)}`, error: true };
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
  if (model === '') return texts.NOT_USED_YET;
  const [name, variant] = model.split('#');
  return variant === undefined || variant === 'none' ? (name ?? model) : texts.withReasoning(name ?? model, variant);
}

export function recordLine(record: Observations, now: number): string {
  const parts = [texts.recordTokens(formatThreshold(record.observationTokens))];
  if (record.generation > 0) parts.push(texts.reflectedTimes(record.generation));
  if (record.updatedAt !== undefined) {
    const age = relativeTime(record.updatedAt, now);
    parts.push(age === texts.AGE_NOW ? texts.UPDATED_JUST_NOW : texts.updatedAgo(age));
  }
  return parts.join(', ');
}

/** `done` is the engine's completed marker, drawn like a priority. */
export type ObservationPriority = 'high' | 'medium' | 'low' | 'done';

const PRIORITIES = new Map<string, ObservationPriority>([
  ['🔴', 'high'],
  ['🟡', 'medium'],
  ['🟢', 'low'],
  ['✅', 'done'],
]);
// Only these markers are taken off the text; any other first word stays.
const MARKER = new RegExp(`^(${[...PRIORITIES.keys()].join('|')})\\s+(.*)$`, 'u');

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
    // The engine's separator between observation chunks.
    if (line === '' || /^--- message boundary( \([^)]*\))? ---$/.test(line)) return [];
    if (line.startsWith('Date:')) {
      // Each observation group starts with its date, so groups of one day would repeat it.
      if (line === date) return [];
      date = line;
      return [{ kind: 'date', depth: 0, text: line.slice('Date:'.length).trim() }];
    }
    const depth = Math.min(3, Math.ceil(indent / 2));
    const bullet = /^[*-]\s+(.*)$/.exec(line)?.[1];
    const content = bullet === undefined ? line : depth > 0 ? bullet.replace(/^->\s*/, '') : bullet;
    // A marker such as `🔴` or `✅`, then a time such as `(14:30)`.
    const [, marker, afterMarker] = MARKER.exec(content) ?? [];
    const priority = marker === undefined ? undefined : PRIORITIES.get(marker);
    const body = afterMarker ?? content;
    const [, time, text = body] = /^\((\d{1,2}:\d{2})\)\s+(.*)$/.exec(body) ?? [];
    if (bullet === undefined && priority === undefined && time === undefined) {
      return [{ kind: 'text', depth, text: line }];
    }
    const kind = bullet !== undefined && depth > 0 ? 'step' : 'item';
    return [{ kind, depth, ...(priority ? { priority } : {}), ...(time ? { time } : {}), text }];
  });
}

export type ThresholdKey = keyof Settings;

export interface ThresholdRow {
  readonly key: ThresholdKey;
  readonly title: string;
  readonly description: string;
}

export const THRESHOLDS = [
  { key: 'messageTokens', ...texts.THRESHOLD_TEXTS.messageTokens },
  { key: 'observationTokens', ...texts.THRESHOLD_TEXTS.observationTokens },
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
  return texts.wholeNumberHint(min, max);
}

/** Whether a save set `key`; a server without the field reports none. */
export function isOverridden(view: SettingsView, key: ThresholdKey): boolean {
  return view.overridden?.includes(key) === true;
}

/** Only a plain whole number of tokens, such as `60000`; empty is null, back to the default. */
export function parseThreshold(key: ThresholdKey, input: string): { value: number | null } | { error: string } {
  const text = input.trim();
  if (text === '') return { value: null };
  const parsed = /^\d+$/.test(text) ? SCHEMAS[key].safeParse(Number(text)) : undefined;
  return parsed?.success ? { value: parsed.data } : { error: thresholdHint(key) };
}
