import type { ReactNode } from 'react';

import { SkeletonText } from '@/ds/components/Skeleton';
import { Txt } from '@/ds/components/Txt';
import { cn } from '@/lib/utils';

export function PanelHeading({ detail, children }: { detail?: ReactNode; children: ReactNode }) {
  return (
    <Txt as="h3" variant="meta" tone="muted" className="flex min-w-0 items-center gap-1.5 px-2 py-1">
      {children}
      {detail === undefined ? null : (
        <>
          {/* The space keeps the count its own word for screen readers: "Links 2". */}{' '}
          <Txt as="span" variant="meta" tone="faint" className="min-w-0 truncate">
            {detail}
          </Txt>
        </>
      )}
    </Txt>
  );
}

interface PanelSubjectFrameProps {
  lead?: ReactNode;
  icon?: ReactNode;
}

function PanelSubjectFrame({ lead, icon, children }: PanelSubjectFrameProps & { children: ReactNode }) {
  const slotted = Boolean(icon || lead);
  return (
    <div className={cn('flex h-control-sm min-w-0 flex-1 items-center gap-1', !slotted && 'ps-2')}>
      {slotted ? (
        <span className="grid h-control-sm min-w-control-sm shrink-0 place-items-center *:col-start-1 *:row-start-1">
          {icon ? <span className={cn('flex items-center', lead && 'invisible')}>{icon}</span> : null}
          {lead}
        </span>
      ) : null}
      {children}
    </div>
  );
}

/** The side panel's heading: `lead` (e.g. a back button) over `icon`, then the title. */
export function PanelSubject({ lead, icon, title }: PanelSubjectFrameProps & { title?: string }) {
  return (
    <PanelSubjectFrame lead={lead} icon={icon}>
      {title ? (
        <Txt as="h2" variant="body-sm" tone="ink" className="min-w-0 flex-1 truncate" title={title}>
          {title}
        </Txt>
      ) : null}
    </PanelSubjectFrame>
  );
}

/** The side panel's heading while the host reads its title. */
export function PanelSubjectSkeleton({ lead, icon }: PanelSubjectFrameProps) {
  return (
    <PanelSubjectFrame lead={lead} icon={icon}>
      <span role="status" aria-label="Loading title" className="flex h-control-sm min-w-0 flex-1 items-center">
        <SkeletonText className="w-48 max-w-full motion-reduce:before:animate-none" />
      </span>
    </PanelSubjectFrame>
  );
}

PanelSubject.Skeleton = PanelSubjectSkeleton;
