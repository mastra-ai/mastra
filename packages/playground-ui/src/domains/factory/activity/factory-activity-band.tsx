import type { FactoryActivityData } from '@mastra/react/hooks/factory';

import { usePromptButton } from '../session/thread/chat/hooks/usePromptButton';
import { ActivityBand, RecapButton } from './activity-band';
import { ACTIVITY_RECAPS } from './activity-model';
import type { ActivityPeriod } from './activity-model';
import { periodActivity } from './period-activity';

const LIVE_LABELS = { working: 'Working', waiting: 'Waiting on you' } as const;

export interface FactoryActivityBandProps {
  period: ActivityPeriod;
  onPeriodChange: (period: ActivityPeriod) => void;
  /** What the host read: `useFactoryActivity` from `@mastra/react`, at `activityDepth(period)`. */
  data: FactoryActivityData;
}

/**
 * A Factory's activity over a period: cards that came in, runs that started and cards that shipped, with the
 * sessions working now. Hidden while the project has no cards. Its recap asks the session for a summary, so
 * mount it inside the session's chat providers, as `DraftStart`'s children.
 */
export function FactoryActivityBand({ period, onPeriodChange, data }: FactoryActivityBandProps) {
  if (data.cardTimes.total === 0) return null;
  const activity = periodActivity({
    period,
    now: data.updatedAt,
    cardTimes: data.cardTimes,
    runStarts: data.runStarts,
  });
  const live = data.live
    ? [
        { count: data.live.working, label: LIVE_LABELS.working },
        { count: data.live.waiting, label: LIVE_LABELS.waiting },
      ]
    : [];
  return (
    <ActivityBand
      period={period}
      onPeriodChange={onPeriodChange}
      activity={activity}
      runs={{ status: data.runsStatus, complete: activity.ranComplete }}
      live={live}
      recap={<ActivityRecapButton period={period} />}
    />
  );
}

function ActivityRecapButton({ period }: { period: ActivityPeriod }) {
  const { label, prompt } = ACTIVITY_RECAPS[period];
  return <RecapButton label={label} {...usePromptButton(prompt)} />;
}
