import type { ReactNode } from 'react';

import { traySurface } from '../activity/activity-model';
import { draftPageClass } from '../card-session/card-draft-view';
import { Composer } from '../session/thread/chat/components/Composer';
import { TranscriptEntries } from '../session/thread/chat/components/Transcript';
import { useChatTranscript } from '../session/thread/chat/context/useChatTranscript';
import { reservedSpaceClass } from '../session/thread/workspace-viewer/layout';
import { Txt } from '@/ds/components/Txt';
import { cn } from '@/utils/cn';

/** The column of a draft's heading and composer; a host's `blocked` section lays out in it too. */
export const draftStartClass = 'flex min-w-0 w-full flex-col items-stretch gap-6';

export interface DraftStartProps {
  /** The question above the composer, e.g. "What should we ship, Ada?". */
  heading: ReactNode;
  /**
   * Drawn instead of the heading and composer while no session can start, e.g. with no model to run on: the
   * host's own labelled section, laid out with `draftStartClass`.
   */
  blocked?: ReactNode;
  /** Whether the composer shows under the heading; a host still finding its Factory leaves it out. */
  composer?: boolean;
  /** Shown under the heading, above the composer, e.g. why the page's settings didn't load. */
  notice?: ReactNode;
  /** Shown in the composer's tray, under the composer: a `StarterBoard`. */
  starters?: ReactNode;
  /** Shown under the composer before the transcript's own notices, e.g. why the last page failed. */
  notices?: ReactNode;
  /** Shown below the composer: a `FactoryActivityBand`. */
  children?: ReactNode;
}

/**
 * A new session's page before its first message: a heading over a composer, with what the session could start
 * on and what the Factory did lately. Mount it inside the session's chat providers. In `SessionView`, pass it as
 * `draftStart`, so the first message hands the page to the transcript.
 */
export function DraftStart({
  heading,
  blocked,
  composer = true,
  notice,
  starters,
  notices,
  children,
}: DraftStartProps) {
  const { transcript } = useChatTranscript();
  const noticeEntries = transcript.entries.filter(entry => entry.kind === 'notice');
  const hasNotices = Boolean(notices) || noticeEntries.length > 0;

  return (
    // `cqw` in the reserved width measures the nearest container: the main area, as under the chat surface.
    <div className="@container">
      <div className={reservedSpaceClass.page}>
        <div className={draftPageClass}>
          <div className="flex w-full min-w-0 flex-col items-center gap-4">
            {blocked ?? (
              <section className={draftStartClass} aria-labelledby="draft-start-heading">
                <Txt as="h2" variant="title" tone="ink" id="draft-start-heading" className="m-0">
                  {heading}
                </Txt>
                {notice}
                {composer && (
                  <div className={cn(traySurface, 'flex flex-col gap-1.5 p-1.5')}>
                    <div className="composer-enter flex w-full max-w-full min-w-0 shrink-0 flex-col gap-1.5">
                      <Composer variant="textarea" />
                    </div>
                    {starters}
                  </div>
                )}
              </section>
            )}
            {hasNotices && (
              <div className="flex w-full flex-col gap-4">
                {notices}
                <TranscriptEntries entries={noticeEntries} onApprove={() => undefined} onRespond={() => undefined} />
              </div>
            )}
          </div>
          {children}
        </div>
      </div>
    </div>
  );
}
