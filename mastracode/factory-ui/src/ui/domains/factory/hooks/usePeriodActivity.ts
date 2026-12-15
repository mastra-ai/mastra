import { useFactoryActivity } from '@mastra/react/hooks/factory';
import type { RunsState } from '@mastra/playground-ui/domains/factory';

import { activityDepth, periodActivity } from '../periodActivity';
import type { ActivityPeriod } from '../periodActivity';

/** What the activity band shows for `period`: its slots and totals, how far its runs are read, and what runs now. */
export function usePeriodActivity(factoryId: string, period: ActivityPeriod) {
  const { cardTimes, runStarts, runsStatus, live, asOf } = useFactoryActivity(factoryId, activityDepth(period));
  const activity = periodActivity({ period, now: asOf, cardTimes, runStarts });
  const runs: RunsState = { status: runsStatus, complete: activity.ranComplete };
  return {
    // A server too old to count cards answers 404: the band then stays hidden.
    hasCards: cardTimes.total > 0,
    activity,
    runs,
    live,
  };
}
