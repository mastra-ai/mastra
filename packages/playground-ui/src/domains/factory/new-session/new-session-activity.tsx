import type { FactoryActivity } from '@mastra/react/hooks/factory';

import { ActivityBand, RecapButton } from '../activity/activity-band';
import { ACTIVITY_RECAPS } from '../activity/activity-model';
import type { ActivityPeriod, RunsState } from '../activity/activity-model';
import { periodActivity } from '../activity/period-activity';
import { usePromptButton } from './use-prompt-button';

export interface NewSessionActivityProps {
  period: ActivityPeriod;
  onPeriodChange: (period: ActivityPeriod) => void;
  /** What the project did over the period's depth, as `useFactoryActivity` reads it. */
  activity: FactoryActivity;
}

function PromptRecapButton({ period }: { period: ActivityPeriod }) {
  const { label, prompt } = ACTIVITY_RECAPS[period];
  return <RecapButton label={label} {...usePromptButton(prompt)} />;
}

/** What came in, ran and shipped over the period, what runs now, and a prompt that recaps it. */
export function NewSessionActivity({ period, onPeriodChange, activity }: NewSessionActivityProps) {
  const { cardTimes, runStarts, runsStatus, live, asOf } = activity;
  // A project with no cards has nothing to show, and neither has a server too old to count them.
  if (cardTimes.total === 0) return null;
  const counted = periodActivity({ period, now: asOf, cardTimes, runStarts });
  const runs: RunsState = { periodStatus: activity.periodStatus, status: runsStatus, complete: counted.ranComplete };
  return (
    <ActivityBand
      period={period}
      onPeriodChange={onPeriodChange}
      activity={counted}
      runs={runs}
      live={[
        { count: live.working, label: 'Working' },
        { count: live.waiting, label: 'Waiting on you' },
      ]}
      recap={
        activity.periodStatus === 'pending' || activity.periodStatus === 'error' ? null : (
          <PromptRecapButton period={period} />
        )
      }
    />
  );
}
