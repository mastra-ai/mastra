import { useId } from 'react';
import type { ReactNode } from 'react';

import { emptyThreadClass } from '../session/empty-thread-state';
import { Txt } from '@/ds/components/Txt';

export interface NewSessionStartLayoutProps {
  /** What the page asks the person, such as "What should we ship?". */
  heading: ReactNode;
  /** Notices of what went wrong before the session could start, under the heading. */
  notices?: ReactNode;
  /** What the person can start from, such as `NewSessionStart.Starters`. */
  starters?: ReactNode;
  /** What happened lately, under the starters, such as `NewSessionStart.Activity`. */
  activity?: ReactNode;
}

/** A new session's empty thread, centred like any other: what to ask, and where to start. Its composer sits below. */
export function NewSessionStartLayout({ heading, notices, starters, activity }: NewSessionStartLayoutProps) {
  const headingId = useId();
  return (
    <div className={emptyThreadClass}>
      {/* The heading centres like any empty thread's; starters and activity keep the page's width and alignment. */}
      <div className="flex w-full max-w-3xl min-w-0 flex-col gap-8 text-left">
        <section className="flex w-full min-w-0 flex-col items-stretch gap-6" aria-labelledby={headingId}>
          <Txt as="h2" variant="title" tone="ink" id={headingId} wrap="balance" align="center" className="m-0">
            {heading}
          </Txt>
          {notices}
          {starters}
        </section>
        {activity}
      </div>
    </div>
  );
}
