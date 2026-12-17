import { toast } from '@mastra/playground-ui/components/Toaster';
import { useIsMutating, useMutation, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';

import { useApiConfig } from '../../../../api/config';
import { queryKeys } from '../../../../api/keys';
import { invalidateSessionQueries } from '../../../../hooks/useWorkspaces';
import type { SessionListRow } from '../services/sessionRows';
import { answerParkedApproval } from '../services/user-sessions';

type Decision = 'approve' | 'decline';
type Answer = { sessionId: string; decision: Decision; rewrite?: SessionListRow['waitingRewrite'] };

/** Answers the tool call a followed card's phase session waits on, from the row of the session following it. */
export function useAnswerParkedApproval(
  factoryId: string,
  sessionId: string | undefined,
  rewrite: SessionListRow['waitingRewrite'],
) {
  const [review, setReview] = useState<Answer>();
  const { baseUrl } = useApiConfig();
  const queryClient = useQueryClient();
  const mutationKey = ['answer-parked-approval', sessionId];
  const answering = useIsMutating({ mutationKey }) > 0;
  const { mutate } = useMutation({
    mutationKey,
    mutationFn: (answer: Answer) =>
      answerParkedApproval(
        baseUrl,
        answer.sessionId,
        answer.decision,
        answer.rewrite?.toolCallId,
        answer.rewrite?.proposalId,
      ),
    onSuccess: (_, { decision }) => {
      void queryClient.invalidateQueries({ queryKey: queryKeys.workItems(factoryId) });
      void invalidateSessionQueries(queryClient, factoryId);
      toast(decision === 'approve' ? 'Approved' : 'Declined');
    },
    onError: error => toast.error(error instanceof Error ? error.message : 'Failed to answer the approval'),
  });
  const answer = (decision: Decision) => {
    if (!sessionId) return;
    // Snapshot the session and both IDs together. A refresh can replace the row while the dialog is open.
    if (rewrite) setReview({ sessionId, decision, rewrite });
    else mutate({ sessionId, decision });
  };
  return {
    answer: sessionId ? answer : undefined,
    answering,
    review,
    dismiss: () => setReview(undefined),
    confirm: () => {
      if (review) mutate(review);
      setReview(undefined);
    },
  };
}
