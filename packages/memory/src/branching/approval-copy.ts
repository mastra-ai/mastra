import type { MastraDBMessage } from '@mastra/core/agent';
import { createThreadBranchError } from './core-compat';

function waitingCalls({ content }: MastraDBMessage) {
  const ids = new Set<string>();
  for (const key of ['pendingToolApprovals', 'suspendedTools']) {
    const waiting = content.metadata?.[key];
    if (waiting && typeof waiting === 'object') for (const id of Object.keys(waiting)) ids.add(id);
  }
  for (const part of content.parts) {
    if (part.type !== 'tool-invocation') continue;
    const { state, toolCallId } = part.toolInvocation;
    if (state === 'approval-requested') ids.add(toolCallId);
    if (state === 'result' || state === 'output-denied' || state === 'output-error') ids.delete(toolCallId);
  }
  return ids;
}

export function branchPrefix(messages: MastraDBMessage[], fork: MastraDBMessage) {
  const history = messages.slice(0, messages.indexOf(fork) + 1);
  const split = history.findIndex(row => waitingCalls(row).size > 0);
  if (split === 0)
    throw createThreadBranchError(
      'BRANCH_INVALID_REQUEST',
      'Cannot branch without a message before the first waiting tool call.',
    );
  return { history, point: split < 0 ? fork : history[split - 1]!, suffix: split < 0 ? [] : history.slice(split) };
}

// A suspended run belongs to the parent. Never expose its waiting call as a child action.
export function copyApprovalSuffix(suffix: MastraDBMessage[], point: MastraDBMessage, threadId: string) {
  const messages: MastraDBMessage[] = [];
  const mapping = new Map<string, string>();
  const nonce = crypto.randomUUID();
  for (const source of suffix) {
    const waiting = waitingCalls(source);
    const content = structuredClone(source.content);
    if (waiting.size) {
      content.parts = content.parts.filter(
        part => part.type !== 'tool-invocation' || !waiting.has(part.toolInvocation.toolCallId),
      );
      if (content.toolInvocations)
        content.toolInvocations = content.toolInvocations.filter(call => !waiting.has(call.toolCallId));
      if (!content.parts.some(part => part.type !== 'step-start' && (part.type !== 'text' || part.text.length > 0)))
        continue;
      if (content.metadata) {
        delete content.metadata.pendingToolApprovals;
        for (const key of ['suspendedTools', 'backgroundTasks']) {
          const entries = content.metadata[key];
          if (!entries || typeof entries !== 'object') continue;
          const kept = Object.entries(entries).filter(([id]) => !waiting.has(id));
          if (kept.length) content.metadata[key] = Object.fromEntries(kept);
          else delete content.metadata[key];
        }
      }
    }
    // Lineage orders by (createdAt, id). Ties with the cutoff must sort after it.
    const prefix = source.createdAt.getTime() === point.createdAt.getTime() ? `${point.id}:` : '';
    const id = `${prefix}${nonce}:${String(messages.length).padStart(10, '0')}`;
    mapping.set(source.id, id);
    messages.push({ ...source, id, threadId, content });
  }
  return { messages, copiedMessageIds: Object.fromEntries(mapping) };
}
