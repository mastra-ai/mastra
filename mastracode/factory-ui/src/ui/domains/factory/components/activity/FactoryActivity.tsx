import { activityDepth, DEFAULT_ACTIVITY_PERIOD, FactoryActivityBand } from '@mastra/playground-ui/domains/factory';
import { useFactoryActivity } from '@mastra/react/hooks/factory';
import { useState } from 'react';

export function FactoryActivity({ factoryId }: { factoryId: string }) {
  const [period, setPeriod] = useState(DEFAULT_ACTIVITY_PERIOD);
  const data = useFactoryActivity(factoryId, activityDepth(period));
  return <FactoryActivityBand period={period} onPeriodChange={setPeriod} data={data} />;
}
