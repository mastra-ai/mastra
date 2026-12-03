import type { PlanResume } from '@mastra/client-js';
import { useState } from 'react';

import { isPlanReadablePath } from '@mastra/react/hooks/factory';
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
  // Reading the plan file comes before the reply starts, so it holds the composer too.
  const [readingPlan, setReadingPlan] = useState(false);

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
    if (!prompt || !feedback.trim() || readingPlan || replying) return;
    setReadingPlan(true);
    const { path, title, plan } = await rejectedPlan(prompt.toolCallId).finally(() => setReadingPlan(false));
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
  };

  return {
    pending: Boolean(prompt),
    isSubmitting: replying || readingPlan,
    submitFeedback,
  };
}
