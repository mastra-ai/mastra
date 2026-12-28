import { NewSessionActivity } from './new-session-activity';
import { NewSessionStartLayout } from './new-session-start-layout';
import { NewSessionStarters } from './new-session-starters';

/**
 * A new session's empty thread. The host reads the data with `useNewSessionStarters` and `useFactoryActivity`
 * from `@mastra/react/hooks/factory`, and puts the parts in the layout's slots:
 *
 * ```tsx
 * <NewSessionStart
 *   heading="What should we ship?"
 *   starters={starters && <NewSessionStart.Starters {...starters} />}
 *   activity={<NewSessionStart.Activity period={period} onPeriodChange={setPeriod} activity={activity} />}
 * />
 * ```
 */
export const NewSessionStart = Object.assign(NewSessionStartLayout, {
  Starters: NewSessionStarters,
  Activity: NewSessionActivity,
});
