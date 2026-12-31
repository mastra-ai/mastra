import type { ReactNode } from 'react';

import { SkeletonText } from '@/ds/components/Skeleton';
import { Txt } from '@/ds/components/Txt';
import { cn } from '@/lib/utils';

export function PanelHeading({ detail, children }: { detail?: ReactNode; children: ReactNode }) {
  return (
    <h3 className="flex min-w-0 items-center gap-1.5 px-2 py-1">
      <Txt as="span" variant="meta" tone="muted">
        {children}
      </Txt>
      {detail === undefined ? null : (
        <>
          {/* The space keeps the count its own word for screen readers: "Links 2". */}{' '}
          <Txt as="span" variant="meta" tone="faint" truncate className="min-w-0">
            {detail}
          </Txt>
        </>
      )}
    </h3>
  );
}

interface PanelSubjectFrameProps {
  lead?: ReactNode;
  icon?: ReactNode;
}

function PanelSubjectFrame({ lead, icon, children }: PanelSubjectFrameProps & { children: ReactNode }) {
  const slotted = Boolean(icon || lead);
  return (
    <div className={cn('flex min-h-control-sm min-w-0 flex-1 items-start gap-1', !slotted && 'ps-2')}>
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

/**
 * The side panel's heading: `lead` (e.g. a back button) over `icon`, then the title. The title takes up to two
 * lines; beside a `lead` the panel shows something else than the card, so it keeps to one.
 */
export function PanelSubject({ lead, icon, title }: PanelSubjectFrameProps & { title?: string }) {
  return (
    <PanelSubjectFrame lead={lead} icon={icon}>
      {title ? (
        <Txt
          as="h2"
          variant="body-sm"
          tone="ink"
          truncate={Boolean(lead)}
          lines={lead ? undefined : 2}
          // Centers one line in the row; a second one grows it down, so the first never moves.
          className="my-[calc((var(--spacing-control-sm)-1lh)/2)] min-w-0 flex-1"
          title={title}
        >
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
        <SkeletonText className="w-48 max-w-full" />
      </span>
    </PanelSubjectFrame>
  );
}

PanelSubject.Skeleton = PanelSubjectSkeleton;
