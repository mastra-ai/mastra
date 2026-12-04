import type { AgentControllerCommandAck, PlanResume } from '@mastra/client-js';
import { toast } from '@mastra/playground-ui/components/Toaster';
import { useMutation, useQueryClient } from '@tanstack/react-query';

import { queryKeys } from '../api/keys';
import {
  RejectedReplyError,
  isEndedPrompt,
} from '@mastra/playground-ui/domains/factory/session/thread/chat/context/ChatSessionActionsContext';
import {
  createAgentControllerClient,
  requireAgentControllerSession,
} from '../ui/domains/chat/services/agentControllerClient';

export { RejectedReplyError, isEndedPrompt };

interface AgentControllerRunMutationArgs {
  agentControllerId: string;
  sessionId: string;
  baseUrl?: string;
  enabled?: boolean;
}

function useSessionInvalidation({ agentControllerId, sessionId }: AgentControllerRunMutationArgs) {
  const queryClient = useQueryClient();
  return async () => {
    await queryClient.invalidateQueries({
      queryKey: queryKeys.agentControllerSession(agentControllerId, sessionId),
      exact: true,
    });
  };
}

export interface SendAgentControllerMessageInput {
  text: string;
  /** Base64-encoded attachments (e.g. pasted images) forwarded to the controller session. */
  files?: Array<{ data: string; mediaType: string; filename?: string }>;
}

export function useSendAgentControllerMessageMutation(args: AgentControllerRunMutationArgs) {
  const { session } = createAgentControllerClient(args);
  const invalidateSession = useSessionInvalidation(args);
  return useMutation({
    mutationFn: (input: SendAgentControllerMessageInput | string) => {
      const { text, files } = typeof input === 'string' ? { text: input, files: undefined } : input;
      return requireAgentControllerSession(session).sendMessage(
        files?.length ? { content: text, files } : { content: text },
      );
    },
    onSuccess: invalidateSession,
  });
}

export function useFollowUpAgentControllerMutation(args: AgentControllerRunMutationArgs) {
  const { session } = createAgentControllerClient(args);
  const invalidateSession = useSessionInvalidation(args);
  return useMutation({
    mutationFn: (text: string) => requireAgentControllerSession(session).followUp(text),
    onSuccess: invalidateSession,
  });
}

export function useAbortAgentControllerMutation(args: AgentControllerRunMutationArgs) {
  const { session } = createAgentControllerClient(args);
  const invalidateSession = useSessionInvalidation(args);
  return useMutation({
    mutationFn: () => requireAgentControllerSession(session).abort(),
    onSuccess: invalidateSession,
  });
}

export function useApproveAgentControllerToolMutation(args: AgentControllerRunMutationArgs) {
  const { session } = createAgentControllerClient(args);
  const invalidateSession = useSessionInvalidation(args);
  return useMutation({
    mutationFn: ({ toolCallId, approved }: { toolCallId: string; approved: boolean }) =>
      requireAgentControllerSession(session).approveTool(toolCallId, approved).then(requireAccepted),
    onSuccess: invalidateSession,
    onError: reportRejectedReply,
  });
}

export function useRespondAgentControllerSuspensionMutation(args: AgentControllerRunMutationArgs) {
  const { session } = createAgentControllerClient(args);
  const invalidateSession = useSessionInvalidation(args);
  return useMutation({
    mutationFn: ({
      toolCallId,
      resumeData,
    }: {
      toolCallId: string;
      /** Passed to the server as is: a string for ask_user, a plan decision, or an object a tool's resume schema describes. */
      resumeData: string | string[] | PlanResume | Record<string, unknown>;
      /** The caller handles a reply to an ended prompt itself, so don't report it. */
      quietWhenEnded?: boolean;
    }) => requireAgentControllerSession(session).respondToToolSuspension(toolCallId, resumeData).then(requireAccepted),
    onSuccess: invalidateSession,
    onError: (error, { quietWhenEnded }) => {
      if (!(quietWhenEnded && isEndedPrompt(error))) reportRejectedReply(error);
      // Refetch so a prompt nothing is waiting on stops offering buttons.
      void invalidateSession();
    },
  });
}

/** The server answers a reply it can't deliver with 200 and `ok: false`. */
function requireAccepted(ack: AgentControllerCommandAck): AgentControllerCommandAck {
  if (ack.ok) return ack;
  throw new RejectedReplyError(ack.reason);
}

function reportRejectedReply(error: Error) {
  toast.error(error.message, { id: 'agent-controller-reply-rejected' });
}
