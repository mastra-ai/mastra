---
'@mastra/playground-ui': minor
---

Added `NewSessionStart`, the empty thread of a new Factory session, so any host can show it. It lays out a heading, notices, the starters a person can begin from, and what the project did lately. The host reads the data with the `@mastra/react` Factory hooks and passes it in.

```tsx
import { NewSessionStart, activityDepth, DEFAULT_ACTIVITY_PERIOD } from '@mastra/playground-ui/domains/factory';
import { useFactoryActivity, useNewSessionStarters } from '@mastra/react/hooks/factory';

const starters = useNewSessionStarters(factoryId);
const [period, setPeriod] = useState(DEFAULT_ACTIVITY_PERIOD);
const activity = useFactoryActivity(factoryId, activityDepth(period));

<NewSessionStart
  heading="What should we ship?"
  starters={starters && <NewSessionStart.Starters {...starters} />}
  activity={<NewSessionStart.Activity period={period} onPeriodChange={setPeriod} activity={activity} />}
/>;
```
