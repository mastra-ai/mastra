import type { PlanResume } from '@mastra/client-js';
import { isPlanReadablePath } from '@mastra/react/hooks/factory';
import { useState } from 'react';

import { parsePlanMarkdown, resolveInlinePlan } from '../components/submit-plan-source';
import { isEndedPrompt } from '../context/ChatSessionActionsContext';
import { useSessionHost } from '../context/SessionHostContext';
import { useChatSessionActions } from '../context/useChatSessionActions';
import { useChatTranscript } from '../context/useChatTranscript';
import type { TimelineEntry } from '../services/transcript';

function pendingSubmitPlan(entries: TimelineEntry[]) {
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const entry = entries[index];
    if (entry?.kind === 'suspension' && entry.toolName === 'submit_plan') return entry;
  }
  return undefined;
}

export function usePendingPlanFeedback() {
  const { transcript, resolvePrompt } = useChatTranscript();
  const { data } = useSessionHost();
  const prompt = pendingSubmitPlan(transcript.entries);
  const { respondToSuspension, replying } = useChatSessionActions();
  // Held from the plan file read until the reply settles, so the composer takes no second answer in between.
  const [sending, setSending] = useState(false);

  /** The plan the feedback answers: inline on the call, else read from the file it points at. */
  const rejectedPlan = async (toolCallId: string) => {
    const inline = resolveInlinePlan(prompt?.suspendPayload, undefined);
    if (inline.plan !== undefined || !inline.path || !isPlanReadablePath(inline.path) || !data.readPlanFile) {
      return { path: inline.path, title: inline.title, plan: inline.plan };
    }
    // A plan file that can't be read still lets the feedback through, without the plan.
    const content = await data.readPlanFile({ path: inline.path, toolCallId }).catch(() => undefined);
    const fetched = content === undefined ? undefined : parsePlanMarkdown(content);
    return { path: inline.path, title: inline.title ?? fetched?.title, plan: fetched?.plan };
  };

  const submitFeedback = async (feedback: string) => {
    if (!prompt || !feedback.trim() || sending || replying) return;
    setSending(true);
    try {
      const { path, title, plan } = await rejectedPlan(prompt.toolCallId);
      const resumeData: PlanResume = {
        action: 'rejected',
        feedback: feedback.trim(),
        ...(path ? { path } : {}),
        ...(title ? { title } : {}),
        ...(plan ? { plan } : {}),
      };
      try {
        await respondToSuspension(prompt.toolCallId, resumeData, { quietWhenEnded: true });
      } catch (error) {
        // Nothing will ever answer a prompt whose run has ended, so drop its card.
        // The caller decides what to do with the text instead.
        if (isEndedPrompt(error)) resolvePrompt(prompt.id);
        throw error;
      }
      resolvePrompt(prompt.id);
    } finally {
      setSending(false);
    }
  };

  return {
    pending: Boolean(prompt),
    isSubmitting: replying || sending,
    submitFeedback,
  };
}
