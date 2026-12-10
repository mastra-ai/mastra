import type { DataPart, MessageFactoryPart } from '@mastra/react/ui';

import { isToolPart, readToolPart } from '../messages/renderers/tool-part';
import type { ToolPart } from '../messages/renderers/tool-part';
import { getTaskSignalData, isSignalData } from '../messages/signal-data';
import type { SignalData } from '../messages/signal-data';
import { toolCardKind, toolInteraction } from './tool-card-kind';
import type { ToolCardContext, ToolCardKind } from './tool-card-kind';
import { groupConsecutive } from '@/ds/components/ai/tool-call';
import type { ConsecutiveGroups } from '@/ds/components/ai/tool-call';

/** Cards that only draw: nothing in them waits on the reader. */
const FOLDABLE_KINDS = new Set<ToolCardKind>(['plain', 'background', 'file_tree', 'sandbox', 'code_mode', 'knowledge']);

export function foldsIntoGroup(part: ToolPart, context: ToolCardContext): boolean {
  const fields = readToolPart(part);
  if (fields.toolCallId === '' || !FOLDABLE_KINDS.has(toolCardKind(fields, context))) return false;
  const { approval, suspended } = toolInteraction(context.metadata, fields.toolName, fields.toolCallId);
  return approval === undefined && suspended === undefined;
}

const isDataPart = (part: MessageFactoryPart): part is DataPart => part.type.startsWith('data-');

/** A context signal (a state signal such as knowledge scopes) drawn in a reply; task lists draw in the task panel. */
export type ContextSignalPart = DataPart & { type: 'data-signal'; data: SignalData };

export const isContextSignalPart = (part: MessageFactoryPart): part is ContextSignalPart =>
  isDataPart(part) &&
  part.type === 'data-signal' &&
  isSignalData(part.data) &&
  part.data.type === 'state' &&
  !getTaskSignalData(part.data);

export type ToolGroupMember = ToolPart | ContextSignalPart;

export const toolGroupKey = (member: ToolGroupMember): string =>
  isContextSignalPart(member) ? `signal:${member.data.id}` : readToolPart(member).toolCallId;

/** Mirrors the renderers: step markers, non-signal data and hidden tools put nothing on screen. */
const drawsNothing = (part: MessageFactoryPart, context: ToolCardContext): boolean => {
  if (part.type === 'step-start') return true;
  if (isDataPart(part)) return !(part.type === 'data-signal' && isSignalData(part.data));
  return isToolPart(part) && toolCardKind(readToolPart(part), context) === 'hidden';
};

/** Keeps only the runs with a tool call in them: context signals alone are not a group of tools. */
function withToolCalls(groups: ConsecutiveGroups<ToolGroupMember>): ConsecutiveGroups<ToolGroupMember> {
  for (const [key, run] of groups.byFirstKey) {
    if (run.some(isToolPart)) continue;
    groups.byFirstKey.delete(key);
    for (const member of run) groups.memberKeys.delete(toolGroupKey(member));
  }
  return groups;
}

/**
 * Runs of plain calls fold under their first member's key. A part that draws nothing neither joins nor breaks a run.
 * With `withContextSignals`, context signals join a run beside the calls too. `min` is how many members fold,
 * `TOOL_GROUP_MIN` by default.
 */
export function collectToolGroups(
  parts: readonly MessageFactoryPart[],
  context: ToolCardContext,
  { withContextSignals = false, min }: { withContextSignals?: boolean; min?: number } = {},
): ConsecutiveGroups<ToolGroupMember> {
  const groups = groupConsecutive(
    parts.filter(part => !drawsNothing(part, context)),
    {
      key: toolGroupKey,
      joins: (part): part is ToolGroupMember =>
        (isToolPart(part) && foldsIntoGroup(part, context)) || (withContextSignals && isContextSignalPart(part)),
      ...(min !== undefined && { min }),
    },
  );
  return withContextSignals ? withToolCalls(groups) : groups;
}
