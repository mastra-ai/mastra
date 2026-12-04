import { SkeletonText } from '@mastra/playground-ui/components/Skeleton';
import { cn } from '@mastra/playground-ui/utils/cn';
import { AgentEditLayout } from '@/domains/agents/components/agent-edit-page/agent-edit-layout';

/** One form field while it loads: its label line and the control's box. */
function FieldSkeleton({ labelWidth, controlHeight = 'h-control-md' }: { labelWidth: string; controlHeight?: string }) {
  return (
    <div className="flex flex-col gap-1.5">
      <SkeletonText line="text-caption" className={labelWidth} />
      <SkeletonText className={cn('w-full', controlHeight)} />
    </div>
  );
}

export interface CmsEditPageSkeletonProps {
  /** Announced while loading, e.g. "Loading scorer". */
  label: string;
}

/**
 * A CMS edit page (scorer, prompt block) while its record loads: the same sidebar and main pane as `AgentEditLayout`,
 * with the sidebar's fields and the main editor as skeletons. Rendered inside the page's own `PageLayout`.
 */
export function CmsEditPageSkeleton({ label }: CmsEditPageSkeletonProps) {
  return (
    <div role="status" aria-label={label} className="contents">
      <AgentEditLayout
        leftSlot={
          <div aria-hidden className="flex w-80 flex-col gap-4 p-4">
            <div className="flex flex-col">
              <SkeletonText line="text-heading" className="w-32" />
              <SkeletonText className="w-56" />
            </div>
            <FieldSkeleton labelWidth="w-12" />
            <FieldSkeleton labelWidth="w-20" controlHeight="h-20" />
            <FieldSkeleton labelWidth="w-14" />
            <FieldSkeleton labelWidth="w-24" />
          </div>
        }
      >
        <div aria-hidden className="flex h-full flex-col gap-3 px-4">
          <SkeletonText line="text-heading" className="w-40" />
          <SkeletonText className="h-96 w-full" />
        </div>
      </AgentEditLayout>
    </div>
  );
}
