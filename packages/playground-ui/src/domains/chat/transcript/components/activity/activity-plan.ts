import type { ReasoningPart } from '@mastra/react/ui';
import type { MessageEntry, SuspensionPrompt, TimelineEntry, ToolCall } from '../../services/transcript';

import { messageEntryView } from '../message-entry-view';
import type { SignalRowView } from '../signals';
import { draws, hasVisibleText, renderableParts, toolFromInvocationPart } from '../transcript-parts';
import type { DrawsDataPart, MessagePart, ToolPart } from '../transcript-parts';
import { groupConsecutive } from '@/ds/components/ai/tool-call';

const TOOLS_DRAWN_AS_MESSAGES = new Set(['ask_user', 'submit_plan', 'skill', 'reply_in_thread']);

export type StretchSignal = Extract<SignalRowView, { kind: 'state' }>;

export type StretchMember =
  | {
      kind: 'tool';
      key: string;
      entryId: string;
      part: ToolPart;
      runtime: ToolCall | undefined;
      messageCreatedAt: Date | string | undefined;
    }
  | { kind: 'reasoning'; key: string; entryId: string; part: ReasoningPart; entryStreaming: boolean }
  | { kind: 'signal'; key: string; entryId: string; signal: StretchSignal };

/** One uninterrupted run of tool calls and reasoning, drawn as a single activity line. */
export interface ActivityStretch {
  key: string;
  members: StretchMember[];
  live: boolean;
  /** From the first member to whatever ended the stretch; unknown while live or when nothing followed. */
  elapsedMs?: number;
}

/** What one entry does with its parts: draw the stretches it hosts, skip the parts an earlier host draws. */
export interface EntryActivity {
  hosts: ReadonlyMap<string, ActivityStretch>;
  hidden: ReadonlySet<string>;
}

export const NO_ACTIVITY: EntryActivity = { hosts: new Map(), hidden: new Set() };

type PartRole = 'joins' | 'ends' | 'ignored';

interface PlanItem {
  key: string;
  entryId: string;
  at?: number;
  /** Set when the item joins a stretch; anything else ends one. */
  member?: StretchMember;
  /** A visible context state signal, carried ahead of a tool run only when one follows. */
  contextSignal?: StretchSignal;
}

type JoinItem = PlanItem & { member: StretchMember };

type MutableEntryActivity = { hosts: Map<string, ActivityStretch>; hidden: Set<string> };

/** A part's identity across renders: tool calls by id, anything else by its slot in `renderableParts`. */
export function activityPartKey(entryId: string, part: MessagePart, index: number): string {
  return part.type === 'tool-invocation' ? part.toolInvocation.toolCallId : `${entryId}:${index}`;
}

function classifyPart(
  part: MessagePart,
  entry: MessageEntry,
  suspensions: ReadonlyMap<string, SuspensionPrompt>,
  drawsData: DrawsDataPart | undefined,
): PartRole {
  switch (part.type) {
    case 'text':
      return hasVisibleText(part.text) ? 'ends' : 'ignored';
    case 'reasoning':
      return draws(part, entry, suspensions) ? 'joins' : 'ignored';
    case 'file':
    case 'error':
      return 'ends';
    case 'tool-invocation': {
      const { toolName, toolCallId } = part.toolInvocation;
      return TOOLS_DRAWN_AS_MESSAGES.has(toolName) || suspensions.has(toolCallId) ? 'ends' : 'joins';
    }
    default:
      return draws(part, entry, suspensions, drawsData) ? 'ends' : 'ignored';
  }
}

function member(entry: MessageEntry, part: MessagePart, index: number): StretchMember | undefined {
  const key = activityPartKey(entry.id, part, index);
  if (part.type === 'tool-invocation') {
    return {
      kind: 'tool',
      key,
      entryId: entry.id,
      part,
      runtime: entry.runtimeTools?.[part.toolInvocation.toolCallId],
      messageCreatedAt: entry.message.createdAt,
    };
  }
  if (part.type === 'reasoning') {
    return { kind: 'reasoning', key, entryId: entry.id, part, entryStreaming: Boolean(entry.streaming) };
  }
  return undefined;
}

function messageTime(entry: MessageEntry): number | undefined {
  const time = new Date(entry.message.createdAt).getTime();
  return Number.isNaN(time) ? undefined : time;
}

function entryItems(
  entry: TimelineEntry,
  suspensions: ReadonlyMap<string, SuspensionPrompt>,
  drawsData: DrawsDataPart | undefined,
): PlanItem[] {
  if (entry.kind !== 'message') return [{ key: entry.id, entryId: entry.id }];

  const parts = renderableParts(entry, drawsData);
  const view = messageEntryView(entry, parts);
  if (view.kind === 'hidden') return [];
  const at = messageTime(entry);
  if (view.kind === 'signal') {
    return [
      {
        key: entry.id,
        entryId: entry.id,
        at,
        contextSignal: view.row.kind === 'state' ? view.row : undefined,
      },
    ];
  }
  if (view.kind !== 'parts') return [{ key: entry.id, entryId: entry.id, at }];
  if (entry.message.role !== 'assistant') {
    const drawsAny = parts.some(part => draws(part, entry, suspensions, drawsData));
    return drawsAny ? [{ key: entry.id, entryId: entry.id, at }] : [];
  }

  return parts.flatMap((part, index): PlanItem[] => {
    const role = classifyPart(part, entry, suspensions, drawsData);
    if (role === 'ignored') return [];
    return [
      {
        key: activityPartKey(entry.id, part, index),
        entryId: entry.id,
        at: part.createdAt ?? at,
        member: role === 'joins' ? member(entry, part, index) : undefined,
      },
    ];
  });
}

function elapsedBetween(start: number | undefined, end: number | undefined): number | undefined {
  if (start === undefined || end === undefined || end < start) return undefined;
  return end - start;
}

function isRunningCall({ member }: JoinItem): boolean {
  return member.kind === 'tool' && toolFromInvocationPart(member.part, member.runtime).status === 'running';
}

function activityOf(plan: Map<string, MutableEntryActivity>, entryId: string): MutableEntryActivity {
  const existing = plan.get(entryId);
  if (existing) return existing;
  const created: MutableEntryActivity = { hosts: new Map(), hidden: new Set() };
  plan.set(entryId, created);
  return created;
}

/**
 * Context state signals lead the run they announce, so they join only a following tool stretch.
 * A signal after a call, before prose, or before a stretch with no calls stays where it was.
 */
function adoptContextSignals(items: PlanItem[]): void {
  for (let index = 0; index < items.length; index++) {
    const first = items[index];
    if (!first?.contextSignal) continue;
    let end = index;
    while (items[end + 1]?.contextSignal) end++;
    const start = index;
    index = end;

    if (items[start - 1]?.member) continue;
    let next = end + 1;
    let joinsRun = false;
    let hasTool = false;
    while (items[next]?.member) {
      joinsRun = true;
      if (items[next]?.member?.kind === 'tool') hasTool = true;
      next++;
    }
    if (!joinsRun || !hasTool) continue;

    for (const item of items.slice(start, end + 1)) {
      const signal = item.contextSignal;
      if (!signal) continue;
      item.member = { kind: 'signal', key: item.key, entryId: item.entryId, signal };
    }
  }
}

/**
 * Cuts a turn into stretches of tool work, across however many entries the server split it into.
 * Each stretch is hosted by the entry holding its first step that has parts, so the host's reveal clock paces
 * anything still streaming; a leading context signal keeps its row in the stretch but its entry draws nothing.
 */
export function planTurnActivity(
  entries: readonly TimelineEntry[],
  suspensions: ReadonlyMap<string, SuspensionPrompt>,
  runningTurn: boolean,
  drawsData?: DrawsDataPart,
): ReadonlyMap<string, EntryActivity> {
  const items = entries.flatMap(entry => entryItems(entry, suspensions, drawsData));
  adoptContextSignals(items);
  const runs = groupConsecutive<PlanItem, JoinItem>(items, {
    key: item => item.key,
    joins: (item): item is JoinItem => item.member !== undefined,
    min: 1,
  });
  const itemAfter = new Map(items.map((item, index) => [item, items.at(index + 1)]));
  const plan = new Map<string, MutableEntryActivity>();

  for (const [key, run] of runs.byFirstKey) {
    const [first, ...rest] = run;
    if (!first) continue;
    const endedBy = itemAfter.get(rest.at(-1) ?? first);
    const live = runningTurn && (endedBy === undefined || run.some(isRunningCall));
    const host = run.find(item => item.member?.kind !== 'signal') ?? first;
    activityOf(plan, host.entryId).hosts.set(host.key, {
      key,
      members: run.map(item => item.member),
      live,
      elapsedMs: live ? undefined : elapsedBetween(host.at, endedBy?.at),
    });
    for (const item of run) {
      if (item !== host) activityOf(plan, item.entryId).hidden.add(item.key);
    }
  }

  return plan;
}

export function hasLiveStretch(plan: ReadonlyMap<string, EntryActivity>): boolean {
  return [...plan.values()].some(({ hosts }) => [...hosts.values()].some(stretch => stretch.live));
}

function sameMember(a: StretchMember, b: StretchMember): boolean {
  if (a.key !== b.key) return false;
  if (a.kind === 'signal') {
    return (
      b.kind === 'signal' &&
      a.signal.stateId === b.signal.stateId &&
      a.signal.mode === b.signal.mode &&
      a.signal.text === b.signal.text
    );
  }
  if (b.kind === 'signal' || a.part !== b.part) return false;
  if (a.kind === 'tool') return b.kind === 'tool' && a.runtime === b.runtime;
  return b.kind === 'reasoning' && a.entryStreaming === b.entryStreaming;
}

function sameStretch(a: ActivityStretch, b: ActivityStretch | undefined): boolean {
  return (
    b !== undefined &&
    a.live === b.live &&
    a.elapsedMs === b.elapsedMs &&
    a.members.length === b.members.length &&
    a.members.every((member, index) => {
      const other = b.members[index];
      return other !== undefined && sameMember(member, other);
    })
  );
}

/** Whether two plans draw an entry the same, so a settled entry skips the re-render a new plan object would cause. */
export function sameEntryActivity(a: EntryActivity | undefined, b: EntryActivity | undefined): boolean {
  if (!a || !b) return a === b;
  if (a.hidden.size !== b.hidden.size || a.hosts.size !== b.hosts.size) return false;
  for (const key of a.hidden) if (!b.hidden.has(key)) return false;
  for (const [key, stretch] of a.hosts) if (!sameStretch(stretch, b.hosts.get(key))) return false;
  return true;
}
