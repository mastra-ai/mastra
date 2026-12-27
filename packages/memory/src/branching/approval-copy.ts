import type { MastraDBMessage } from '@mastra/core/agent';
import { createThreadBranchError } from './core-compat';

function entryCallId(key: string, entry: unknown) {
  // Older rows use the tool name as the key, not the call ID.
  const id = (entry as { toolCallId?: unknown } | null)?.toolCallId;
  return typeof id === 'string' ? id : key;
}

function hasWaitingPrompt(content: MastraDBMessage['content'], toolCallId: string) {
  for (const key of ['suspendedTools', 'pendingToolApprovals']) {
    const entries = content.metadata?.[key];
    if (
      entries &&
      typeof entries === 'object' &&
      Object.entries(entries).some(([key, entry]) => entryCallId(key, entry) === toolCallId)
    )
      return true;
  }
  return content.parts.some(part => {
    if (part.type !== 'data-tool-call-suspended' && part.type !== 'data-tool-call-approval') return false;
    const data = part.data as { toolCallId?: string; resumed?: boolean } | undefined;
    return data?.toolCallId === toolCallId && !data.resumed;
  });
}

const REQUEST_KEYS = ['suspendedTools', 'pendingToolApprovals', 'requireApprovalMetadata'];

function waitingCalls({ content }: MastraDBMessage, latest = false) {
  const ids = new Set<string>();
  const finished = new Set<string>();
  // Approval metadata disappears as soon as execution starts, before the result is saved.
  for (const part of content.parts) {
    if (part.type !== 'tool-invocation') continue;
    const { state, toolCallId } = part.toolInvocation;
    if (state === 'result') {
      // A background task returns a placeholder while it runs. Only split if it also asks for input.
      const task = part.providerMetadata?.mastra?.backgroundTask as { status?: string } | undefined;
      if (task?.status === 'running' && hasWaitingPrompt(content, toolCallId)) ids.add(toolCallId);
      else finished.add(toolCallId);
    } else if (state !== 'output-denied' && state !== 'output-error') ids.add(toolCallId);
    else finished.add(toolCallId);
  }
  // Agent networks save a waiting call only as metadata on a text message. Resume reads the
  // latest assistant message alone, so older requests on earlier rows were already answered.
  if (latest)
    for (const key of REQUEST_KEYS) {
      const entries = content.metadata?.[key];
      if (!entries || typeof entries !== 'object') continue;
      for (const [name, entry] of Object.entries(entries)) {
        const id = entryCallId(name, entry);
        if (!finished.has(id)) ids.add(id);
      }
    }
  return ids;
}

export function branchPrefix(messages: MastraDBMessage[], fork: MastraDBMessage) {
  const history = messages.slice(0, messages.indexOf(fork) + 1);
  const latest = [...history].reverse().find(row => row.role === 'assistant');
  const split = history.findIndex(row => waitingCalls(row, row === latest).size > 0);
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
  const latest = [...suffix].reverse().find(row => row.role === 'assistant');
  for (const source of suffix) {
    const waiting = waitingCalls(source, source === latest);
    const content = structuredClone(source.content);
    if (waiting.size) {
      content.parts = content.parts.filter(part => {
        if (part.type === 'tool-invocation') return !waiting.has(part.toolInvocation.toolCallId);
        if (part.type !== 'data-tool-call-suspended' && part.type !== 'data-tool-call-approval') return true;
        // Core can resume an unresolved prompt even when the prompt has no call ID.
        const data = part.data as { toolCallId?: string; resumed?: boolean } | undefined;
        return data?.resumed === true && !waiting.has(data.toolCallId ?? '');
      });
      // A provider reasoning item needs a following item in the same step.
      let hasFollowingItem = false;
      content.parts = content.parts
        .reverse()
        .filter(part => {
          if (part.type === 'reasoning') return hasFollowingItem;
          hasFollowingItem = part.type !== 'step-start';
          return true;
        })
        .reverse();
      if (content.toolInvocations)
        content.toolInvocations = content.toolInvocations.filter(call => !waiting.has(call.toolCallId));
      if (!content.parts.some(part => part.type !== 'step-start' && (part.type !== 'text' || part.text.length > 0)))
        continue;
      if (content.metadata) {
        for (const key of [...REQUEST_KEYS, 'backgroundTasks']) {
          const entries = content.metadata[key];
          if (!entries || typeof entries !== 'object') continue;
          const kept = Object.entries(entries).filter(([key, entry]) => !waiting.has(entryCallId(key, entry)));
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
