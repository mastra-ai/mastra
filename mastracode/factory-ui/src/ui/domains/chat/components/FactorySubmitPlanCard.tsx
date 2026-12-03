import type { TranscriptSubmitPlanProps } from '@mastra/playground-ui/domains/chat/transcript/components/slots';
import {
  SubmitPlanCard,
  SubmitPlanCardSkeleton,
} from '@mastra/playground-ui/domains/factory/session/thread/chat/components/SubmitPlanCard';
import { resolveInlinePlan } from '@mastra/playground-ui/domains/factory/session/thread/chat/components/submit-plan-source';
import { useSubmittedPlanFile } from '@mastra/react/hooks/factory';

import { useThreadWorkspacePath } from '../../workspace-viewer/hooks/useThreadWorkspacePath';

/** The plan card, with the plan file read from the session workspace when the call carries no inline plan. */
export function FactorySubmitPlanCard(props: TranscriptSubmitPlanProps) {
  const inline = resolveInlinePlan(props.input, props.output);
  const workspace = useThreadWorkspacePath();
  const file = useSubmittedPlanFile({
    workspacePath: workspace.workspacePath,
    path: inline.path,
    toolCallId: props.toolCallId,
    enabled: inline.plan === undefined,
  });

  // Responding while the plan is still read would back-fill an empty plan into the durable result.
  if (file.reading || (inline.plan === undefined && file.content === undefined && workspace.isPending)) {
    return <SubmitPlanCardSkeleton input={props.input} output={props.output} />;
  }
  return <SubmitPlanCard {...props} file={file.content} />;
}
