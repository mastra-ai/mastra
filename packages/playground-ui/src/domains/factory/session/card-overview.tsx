import type { ReactNode } from 'react';

import { SourceDescriptionLines } from './card-description';
import { overviewSectionClass } from './session-layout';
import { Txt } from '@/ds/components/Txt';

export function SectionLoadError({ children }: { children: string }) {
  return (
    <Txt variant="caption" tone="muted" className="mx-2">
      {children}
    </Txt>
  );
}

/** The overview while it loads. */
export function OverviewSkeleton() {
  return (
    <section role="status" aria-label="Loading overview" className={overviewSectionClass}>
      <SourceDescriptionLines />
    </section>
  );
}

export interface CardOverviewProps {
  /** The card's own change request, linked above the source row. */
  reference?: ReactNode;
  /** The upstream source row, e.g. `CardSourceRow`. */
  source?: ReactNode;
  /** The card's body, e.g. `CardDescription`. */
  description?: ReactNode;
  /** What the card's board run says it is doing, right after the card. */
  automation?: ReactNode;
  /** Change requests, related cards and load errors; the section hides when empty. */
  activity?: ReactNode;
}

/** A card's overview in the session panel's first card: the card itself, then its activity. */
export function CardOverview({ reference, source, description, automation, activity }: CardOverviewProps) {
  return (
    <>
      <section aria-label="Card" className={`${overviewSectionClass} empty:hidden`}>
        {reference}
        {source}
        {description}
      </section>
      {automation}
      {activity ? (
        <section aria-label="Card activity" className={overviewSectionClass}>
          {activity}
        </section>
      ) : null}
    </>
  );
}
