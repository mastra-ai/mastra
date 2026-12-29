import type { MastraDBMessage, MastraToolInvocationPart } from '@mastra/core/agent/message-list';
import { CLIENT_MESSAGE_ID_KEY } from '../lib/mastra-db';
import type { MastraDBMessageMetadata } from '../lib/mastra-db';

const toolCallHasOutput = (parts: MastraDBMessage['content']['parts'], toolCallId: string): boolean =>
  parts.some(part => {
    if (part.type !== 'tool-invocation') return false;
    const invocation = (part as MastraToolInvocationPart).toolInvocation;
    if (invocation.toolCallId !== toolCallId) return false;
    return invocation.state === 'result' || (invocation as { result?: unknown }).result != null;
  });

const filterUnresolvedApprovals = <T extends { toolCallId: string }>(
  entries: Record<string, T> | undefined,
  parts: MastraDBMessage['content']['parts'],
): Record<string, T> | undefined => {
  if (!entries || typeof entries !== 'object') return undefined;
  const pending = Object.fromEntries(
    Object.entries(entries).filter(
      ([, approval]) =>
        approval &&
        typeof approval === 'object' &&
        typeof approval.toolCallId === 'string' &&
        !toolCallHasOutput(parts, approval.toolCallId),
    ),
  );
  return Object.keys(pending).length ? pending : undefined;
};

/**
 * Normalize persisted initial messages back into the stream-friendly shape the
 * UI renders from. Mirrors `main`'s `resolveInitialMessages`:
 *
 * - Converts persisted `pendingToolApprovals` (DB shape) into
 *   `requireApprovalMetadata` (stream shape) so reloaded threads still render
 *   approve/decline buttons, filtering out approvals whose tool already
 *   produced output, and marks the message `mode: 'stream'`.
 * - Drops assistant completion messages flagged `suppressFeedback`, which are
 *   persisted by the supervisor agent but must stay hidden on reload.
 */
export const resolveInitialMessages = (messages: MastraDBMessage[]): MastraDBMessage[] =>
  messages
    .filter(message => {
      const metadata = message.content?.metadata as MastraDBMessageMetadata | undefined;
      if (metadata?.completionResult?.suppressFeedback || metadata?.isTaskCompleteResult?.suppressFeedback) {
        return false;
      }
      return true;
    })
    .map(message => {
      const metadata = message.content?.metadata as MastraDBMessageMetadata | undefined;

      // A persisted/refetched thread must never show a stuck "sending" bubble
      // and must never carry the optimistic correlation key: the pending status
      // and its `clientMessageId` are transient UI state. The `clientMessageId`
      // can survive into storage (it is sent to the server with the message), so
      // strip it on every reload regardless of pending status; the rendered row
      // key falls back to the stable server `id`.
      const normalizedMessage =
        metadata && (metadata.status === 'pending' || CLIENT_MESSAGE_ID_KEY in metadata)
          ? (() => {
              const { [CLIENT_MESSAGE_ID_KEY]: _omitClientMessageId, ...rest } = metadata;
              const { status: _omitStatus, ...restWithoutStatus } = rest;
              return {
                ...message,
                content: {
                  ...message.content,
                  metadata: metadata.status === 'pending' ? restWithoutStatus : rest,
                },
              };
            })()
          : message;

      const normalizedMetadata = normalizedMessage.content?.metadata as MastraDBMessageMetadata | undefined;
      if (
        !normalizedMetadata?.pendingToolApprovals &&
        !normalizedMetadata?.requireApprovalMetadata &&
        !normalizedMetadata?.suspendedTools
      ) {
        return normalizedMessage;
      }

      const { pendingToolApprovals, requireApprovalMetadata, suspendedTools, ...restMetadata } = normalizedMetadata;
      const parts = normalizedMessage.content.parts;
      const pending = filterUnresolvedApprovals(pendingToolApprovals, parts);
      const required = { ...filterUnresolvedApprovals(requireApprovalMetadata, parts), ...pending };
      const suspended = filterUnresolvedApprovals(suspendedTools, parts);

      return {
        ...normalizedMessage,
        content: {
          ...normalizedMessage.content,
          metadata: {
            ...restMetadata,
            ...(pendingToolApprovals ? { mode: 'stream' as const } : {}),
            ...(pending ? { pendingToolApprovals: pending } : {}),
            ...(Object.keys(required).length ? { requireApprovalMetadata: required } : {}),
            ...(suspended ? { suspendedTools: suspended } : {}),
          },
        },
      };
    });
