import type { PlanResume } from '@mastra/client-js';

import { parsePlanMarkdown, resolveInlinePlan } from './submit-plan-source';
import type { TranscriptSubmitPlanProps } from '@/domains/chat/transcript/components/slots';
import {
  Plan,
  PlanActionGroup,
  PlanBody,
  PlanContent,
  PlanControls,
  PlanCopyButton,
  PlanExpandButton,
  PlanHeader,
  PlanHeaderActions,
  PlanIntro,
  PlanLabel,
  PlanMain,
  PlanPath,
  PlanTitle,
} from '@/ds/components/ai/plan';
import { Button } from '@/ds/components/Button';
import { SkeletonText } from '@/ds/components/Skeleton';
import { Txt } from '@/ds/components/Txt';

/**
 * The `submit_plan` approval and history card.
 *
 * Content resolution lives in `submit-plan-source.ts`. When the call carries no
 * inline plan, the host reads the plan file and passes its markdown as `file`;
 * while it reads, it shows `SubmitPlanCardSkeleton` instead. On approve/reject
 * the card back-fills `path`/`title`/`plan` into the resume data so the persisted
 * tool result replays the plan durably even after the plan file changes or disappears.
 */

export interface SubmitPlanCardProps extends TranscriptSubmitPlanProps {
  /** The plan file's markdown, for a call that carries no inline plan. */
  file?: string;
}

export function SubmitPlanCard({ input, output, isSubmitting = false, onRespond, file }: SubmitPlanCardProps) {
  const inline = resolveInlinePlan(input, output);
  const path = inline.path;
  const fetched = inline.plan === undefined && file !== undefined ? parsePlanMarkdown(file) : undefined;

  const title = inline.title ?? fetched?.title ?? 'Plan';
  const plan = inline.plan ?? fetched?.plan ?? '';
  const unavailable = inline.plan === undefined && !fetched;
  // Never approve a plan with no visible body (missing, blank, or submitting).
  // Reject stays available when the plan file can't be read.
  const approveDisabled = isSubmitting || plan.trim().length === 0;

  const respond = (response: PlanResume) =>
    onRespond?.({
      ...response,
      ...(path ? { path } : {}),
      ...(plan ? { plan } : {}),
      ...(title !== 'Plan' || plan ? { title } : {}),
    });

  return (
    <Plan role="group" aria-label="Plan approval">
      <PlanHeader>
        <PlanLabel />
        <PlanHeaderActions>
          <PlanCopyButton content={plan} disabled={plan.length === 0} />
        </PlanHeaderActions>
      </PlanHeader>
      <PlanBody>
        <PlanIntro>
          <PlanTitle>{title}</PlanTitle>
          {path ? <PlanPath>{path}</PlanPath> : null}
        </PlanIntro>
        <PlanMain>
          {unavailable ? (
            <Txt variant="caption" tone="muted" role="note" className="my-2">
              The plan could not be loaded from {path ?? 'its file'}. You can still respond below.
            </Txt>
          ) : (
            <PlanContent>{plan}</PlanContent>
          )}
          {inline.feedback ? (
            <div role="note" aria-label="Plan feedback" className="mt-4 border-l-2 border-badge-green-indicator pl-3">
              <Txt variant="meta" tone="muted" className="mb-1">
                Feedback
              </Txt>
              <Txt variant="caption" tone="ink" className="whitespace-pre-wrap">
                {inline.feedback}
              </Txt>
            </div>
          ) : null}
          {onRespond ? (
            <PlanControls>
              <>
                <PlanActionGroup className="justify-end">
                  <Button
                    type="button"
                    size="sm"
                    variant="primary"
                    className="whitespace-nowrap"
                    aria-label="Approve the plan and build it"
                    disabled={approveDisabled}
                    onClick={() => respond({ action: 'approved' })}
                  >
                    Approve & build
                  </Button>
                </PlanActionGroup>
                <span className="flex justify-center">
                  <PlanExpandButton />
                </span>
                <PlanActionGroup>
                  <Button
                    type="button"
                    size="sm"
                    className="whitespace-nowrap"
                    aria-label="Reject the plan"
                    disabled={isSubmitting}
                    onClick={() => respond({ action: 'rejected' })}
                  >
                    Reject
                  </Button>
                </PlanActionGroup>
              </>
            </PlanControls>
          ) : (
            // Resolved cards keep the expand control; it hides itself when the collapsed body is not clipped.
            <PlanControls />
          )}
        </PlanMain>
      </PlanBody>
    </Plan>
  );
}

/** The plan card while the host reads the plan file: no body yet, and nothing to respond to. */
export function SubmitPlanCardSkeleton({ input, output }: Pick<TranscriptSubmitPlanProps, 'input' | 'output'>) {
  const { title, path } = resolveInlinePlan(input, output);
  return (
    <Plan role="group" aria-label="Plan approval">
      <PlanHeader>
        <PlanLabel />
      </PlanHeader>
      <PlanBody>
        <PlanIntro>
          <PlanTitle>{title ?? 'Plan'}</PlanTitle>
          {path ? <PlanPath>{path}</PlanPath> : null}
        </PlanIntro>
        <PlanMain>
          <div role="status" aria-label="Loading plan" className="my-2 flex flex-col">
            <SkeletonText line="text-body-sm" className="w-3/4" />
            <SkeletonText line="text-body-sm" className="w-full" />
            <SkeletonText line="text-body-sm" className="w-2/3" />
          </div>
        </PlanMain>
      </PlanBody>
    </Plan>
  );
}
