import type { Observations, RpcActivity, RpcStatus } from '../rpc.js';
import type { SessionView } from './view-state.js';

// Text for the footer, the sidebar and the dialogs. Pure, so it runs under Vitest without OpenTUI.
// The counter copies Mastra Code's status line (mastracode/tui/src/tui/status-line.ts and
// components/om-progress.ts): used tokens with one decimal, capacity in whole thousands.

/** Shown wherever something is still loading. */
export const LOADING = 'Loading...';

/** Said wherever the session's location has no server part. */
export const NOT_INSTALLED = 'Memory is not installed for this project. Add @mastra/opencode to its plugins.';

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

/** Why memory is off, in a few words for the footer. */
export function offReason(status: RpcStatus | undefined): string | undefined {
  switch (status?.reason) {
    case 'child':
      return 'subagent';
    case 'backlog':
      return 'run /memory attach';
    case 'disabled':
      return 'disabled';
    case 'invalid-options':
      return 'fix plugin options';
    case 'error':
      return 'error, see /memory';
    default:
      return undefined;
  }
}

/**
 * Why memory is off, as a sentence for the `/memory` dialog, following the meaning of each reason
 * in `statusSchema`. For `invalid-options` and `error` the dialog adds `lastError.message` below.
 */
export function offExplanation(status: RpcStatus): string {
  switch (status.reason) {
    case 'child':
      return 'Memory is off for subagent sessions. The parent session keeps the memory.';
    case 'backlog':
      return 'This session had too much history when memory first saw it. Run /memory attach to observe it in batches.';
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

/** The footer line, split so the view can color each part. */
export type FooterLine =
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
 * The footer line of a session. Used is pending message tokens plus observation tokens; capacity
 * is the two effective thresholds, so the counter fills up as both grow, as in Mastra Code.
 */
export function footerLine(view: SessionView | undefined): FooterLine {
  // No server part means the plugin is not installed for that project; a footer there would be
  // noise in every such project, so only the `/memory` dialog explains it.
  if (view === undefined || view.availability === 'unavailable') return { kind: 'hidden' };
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

/** One sidebar entry's text: the server's own text, or a default for its kind when that is empty. */
export function activityText(entry: RpcActivity): string {
  const text = entry.text.replace(/\s+/g, ' ').trim();
  return text === '' ? ACTIVITY_FALLBACK[entry.kind] : text;
}

/** The newest `count` entries, newest first, as the sidebar lists them. */
export function recentActivity(activity: readonly RpcActivity[], count: number): RpcActivity[] {
  return activity.slice(-count).reverse();
}

/** A resolved `provider/model`, or a placeholder before the first Observer or Reflector call. */
export function modelText(model: string): string {
  return model === '' ? 'set on first use' : model;
}

/** The line under `/memory view`: size, reflection count and age of the observations. */
export function recordLine(record: Observations, now: number): string {
  const parts = [`${formatTokens(record.observationTokens)}k tokens`];
  if (record.generation > 0) parts.push(`reflected ${record.generation}x`);
  if (record.updatedAt !== undefined) {
    const age = relativeTime(record.updatedAt, now);
    parts.push(age === 'now' ? 'updated just now' : `updated ${age} ago`);
  }
  return parts.join(', ');
}

/** A one-line status summary for the `/memory` dialog. */
export function statusSummary(view: SessionView | undefined): string {
  if (view === undefined || view.availability === 'loading') return LOADING;
  if (view.availability === 'unavailable') return NOT_INSTALLED;
  const status = view.status;
  if (status === undefined) return 'Could not load the memory status.';
  if (!status.managed && status.attach === undefined) return offExplanation(status);
  const line = footerLine(view);
  if (line.kind !== 'on') return 'Memory is on.';
  const parts = [`${line.counter}${line.percent === undefined ? '' : ` ${line.percent}%`}`];
  parts.push(line.label ?? 'idle');
  if (line.buffered) {
    parts.push(`${status.bufferedChunks} ${status.bufferedChunks === 1 ? 'observation' : 'observations'} waiting`);
  }
  return `Memory is on: ${parts.join(', ')}`;
}
