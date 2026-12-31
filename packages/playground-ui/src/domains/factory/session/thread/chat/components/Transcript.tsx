import type { ComponentProps } from 'react';
import { useCallback, useContext, useMemo } from 'react';
import { isEndedPrompt } from '../context/ChatSessionActionsContext';
import { SessionHostContext } from '../context/SessionHostContext';
import { useChatSessionActions } from '../context/useChatSessionActions';
import { useChatSessionContext } from '../context/useChatSessionContext';
import { useChatTranscript } from '../context/useChatTranscript';

import { drawsRoutingSwitch } from '../services/routingSwitch';
import type { SuspensionResumeData } from '../services/transcript';
import { FactoryKnowledgeLinks } from './knowledge/FactoryKnowledgeLinks';
import { RoutingSwitchPart } from './RoutingSwitchActivity';
import { RunErrorNotice } from './RunErrorNotice';
import { SubmitPlanCard } from './SubmitPlanCard';
import { NotificationCard, NotificationSummaryCard } from './TranscriptNotifications';
import { ApprovalCard, SubagentCard, SuspensionCard } from './TranscriptPromptCards';
import { TranscriptSlotsProvider } from '@/domains/chat/transcript/components/slots';
import type { TranscriptSlots } from '@/domains/chat/transcript/components/slots';
import { TranscriptEntries as HostTranscriptEntries } from '@/domains/chat/transcript/components/transcript-entries';
import type { TranscriptTail } from '@/domains/chat/transcript/components/transcript-entries';

import { ArrivalScope } from '@/ds/components/Arrival';

export type { TranscriptTail };

/** Factory's own cards for the rows that act on its backend. */
const FACTORY_TRANSCRIPT_SLOTS: TranscriptSlots = {
  RunError: RunErrorNotice,
  Notification: NotificationCard,
  NotificationSummary: NotificationSummaryCard,
  Approval: ApprovalCard,
  Suspension: SuspensionCard,
  Subagent: SubagentCard,
  SubmitPlan: SubmitPlanCard,
  DataPart: { draws: drawsRoutingSwitch, Component: RoutingSwitchPart },
};

export function TranscriptEntries({
  replyPlatform,
  ...props
}: ComponentProps<typeof HostTranscriptEntries> & Pick<TranscriptSlots, 'replyPlatform'>) {
  const HostSubmitPlan = useContext(SessionHostContext)?.slots?.SubmitPlan;
  const slots = useMemo(
    () => ({ ...FACTORY_TRANSCRIPT_SLOTS, ...(HostSubmitPlan ? { SubmitPlan: HostSubmitPlan } : {}), replyPlatform }),
    [HostSubmitPlan, replyPlatform],
  );
  return (
    <TranscriptSlotsProvider slots={slots}>
      <FactoryKnowledgeLinks>
        <HostTranscriptEntries {...props} />
      </FactoryKnowledgeLinks>
    </TranscriptSlotsProvider>
  );
}

export function Transcript({ tail }: { tail?: TranscriptTail }) {
  const { sessionEnabled, owner, chatPlatform } = useChatSessionContext();
  const { transcript, resolvePrompt, busy, viewerId } = useChatTranscript();
  const { entries } = transcript;
  const { approveTool: approve, respondToSuspension: respond, replying } = useChatSessionActions();

  // Pinned: these reach every entry, and a fresh pair each token would redraw the lot.
  const onApprove = useCallback(
    async (toolCallId: string, approved: boolean, promptId: string) => {
      const done = await approve(toolCallId, approved).then(
        () => true,
        // The mutation already reported it. Drop a prompt whose run has ended;
        // keep any other so the card stays truthful.
        isEndedPrompt,
      );
      if (done) resolvePrompt(promptId);
    },
    [approve, resolvePrompt],
  );
  const onRespond = useCallback(
    async (toolCallId: string, resumeData: SuspensionResumeData, promptId: string) => {
      const done = await respond(toolCallId, resumeData).then(
        () => true,
        // The mutation already reported it. Drop a prompt whose run has ended;
        // keep any other so the card stays truthful.
        isEndedPrompt,
      );
      if (done) resolvePrompt(promptId);
    },
    [respond, resolvePrompt],
  );

  return (
    <ArrivalScope>
      <TranscriptEntries
        entries={entries}
        restoredHistory
        isSubmitting={replying || !sessionEnabled}
        onApprove={onApprove}
        onRespond={onRespond}
        running={busy}
        viewerId={viewerId}
        owner={owner}
        replyPlatform={chatPlatform}
        tail={tail}
      />
    </ArrivalScope>
  );
}
