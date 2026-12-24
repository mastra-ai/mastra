import { activityDepth, DEFAULT_ACTIVITY_PERIOD, NewSessionStart } from '@mastra/playground-ui/domains/factory';
import { useFactoryActivity } from '@mastra/react/hooks/factory';
import { useState } from 'react';

export function FactoryActivity({ factoryId }: { factoryId: string }) {
  const [period, setPeriod] = useState(DEFAULT_ACTIVITY_PERIOD);
  const activity = useFactoryActivity(factoryId, activityDepth(period));
  return <NewSessionStart.Activity period={period} onPeriodChange={setPeriod} activity={activity} />;
}
