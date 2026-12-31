import type { LucideIcon } from 'lucide-react';

import type { ActivityCall } from './activity-members';
import { agentGlyph } from '@/ds/components/AgentIndicator';
import type { AgentIndicatorState } from '@/ds/components/AgentIndicator';
import { presentTool, toolPhrases } from '@/ds/components/ai/tool-call';
import { formatDuration } from '@/utils/duration';

export interface ActivityWords {
  icon: LucideIcon;
  label: string;
  detail?: string;
  /** How long settled calls took, to the second: "1m 12s". A lone thought says it in its label. */
  duration?: string;
}

export interface CallsOutcome {
  failed: number;
  incomplete: number;
}

type WordedCall = Pick<ActivityCall, 'toolName' | 'args' | 'status'>;

/** The integration a call's tool comes from, such as "Slack" for `slack_send_message`; undefined for built-in tools. */
export type ToolSource = (toolName: string) => string | undefined;

/** What a call is called in a sentence: its integration when it has one, else its kind ("Read", "Run"). */
const kindLabel = ({ toolName, args }: WordedCall, source: ToolSource | undefined) =>
  source?.(toolName) ?? presentTool(toolName, args).label;

const SUMMARY_KINDS = 3;

function secondsDuration(elapsedMs: number | undefined): string | undefined {
  if (elapsedMs === undefined || elapsedMs < 1_000) return undefined;
  return formatDuration(Math.round(elapsedMs / 1_000) * 1_000);
}

/** "Read files, ran a command": each kind once, in order of first use. */
function summarize(calls: readonly WordedCall[], source?: ToolSource): string {
  const counts = new Map<string, number>();
  for (const call of calls) {
    const label = kindLabel(call, source);
    counts.set(label, (counts.get(label) ?? 0) + 1);
  }
  const phrases = [...counts].map(([label, count]) => {
    const { one, many } = toolPhrases(label);
    return count === 1 ? one : many;
  });
  const rest = phrases.length - SUMMARY_KINDS;
  const said = rest > 0 ? [...phrases.slice(0, SUMMARY_KINDS), `and ${rest} more`] : phrases;
  const sentence = said.join(', ');
  return sentence.charAt(0).toUpperCase() + sentence.slice(1);
}

export function stretchPose(calls: readonly WordedCall[], live: boolean): AgentIndicatorState {
  if (!live) return 'idle';
  const running = calls.findLast(call => call.status === 'running');
  return running ? presentTool(running.toolName, running.args).pose : 'thinking';
}

/** What the stretch is doing now: the latest running call, or thinking between calls. */
export function liveWords(calls: readonly WordedCall[], source?: ToolSource): ActivityWords {
  const running = calls.findLast(call => call.status === 'running');
  if (!running) return { icon: agentGlyph('thinking'), label: 'Thinking' };
  const { icon, label, detail, description } = presentTool(running.toolName, running.args);
  const integration = source?.(running.toolName);
  if (integration) return { icon, label: toolPhrases(integration).live };
  if (description) return { icon, label: description };
  // A file being written goes by its name: a folder in front would push the name out of a narrow line.
  const writes = label === 'Edit' || label === 'Write';
  return { icon, label: toolPhrases(label).live, detail: writes ? detail?.split('/').at(-1) : detail };
}

/**
 * What a run still on these calls is doing: its running call, or between calls the latest one, so the line keeps
 * its verb and only what changes ("Reading a.ts" → "Reading b.ts") moves.
 */
export function currentWords(calls: readonly WordedCall[], source?: ToolSource): ActivityWords {
  const latest = calls.findLast(call => call.status === 'running') ?? calls.at(-1);
  if (!latest) return liveWords(calls, source);
  return liveWords([{ ...latest, status: 'running' }], source);
}

/** What the stretch did: a lone call in the past tense, several as one sentence of kinds. */
export function settledWords(calls: readonly WordedCall[], elapsedMs?: number, source?: ToolSource): ActivityWords {
  const duration = secondsDuration(elapsedMs);
  const [first] = calls;
  if (!first) return { icon: agentGlyph('idle'), label: duration ? `Thought for ${duration}` : 'Thought' };
  const { icon, label, detail } = presentTool(first.toolName, first.args);
  const integration = source?.(first.toolName);
  if (calls.length === 1) {
    return integration
      ? { icon, label: toolPhrases(integration).done, duration }
      : { icon, label: toolPhrases(label).done, detail, duration };
  }
  const oneKind = new Set(calls.map(call => presentTool(call.toolName, call.args).pose)).size === 1;
  return { icon: oneKind ? icon : agentGlyph('tool'), label: summarize(calls, source), duration };
}

/** The line's accessible name: what it says, as one phrase. */
export function wordsName({ label, detail, duration }: ActivityWords): string {
  const said = detail ? `${label} ${detail}` : label;
  return duration ? `${said}, ${duration}` : said;
}

export function callsOutcome(calls: readonly WordedCall[]): CallsOutcome {
  return {
    failed: calls.filter(call => call.status === 'error').length,
    incomplete: calls.filter(call => call.status === 'running').length,
  };
}

/** "1 failed and 2 incomplete" for several calls; a lone call only says it never finished. */
export function outcomeText({ failed, incomplete }: CallsOutcome, callCount: number): string {
  if (callCount <= 1) return incomplete > 0 ? 'incomplete' : '';
  const counts = [
    { count: failed, word: 'failed' },
    { count: incomplete, word: 'incomplete' },
  ];
  return counts
    .filter(({ count }) => count > 0)
    .map(({ count, word }) => `${count} ${word}`)
    .join(' and ');
}
