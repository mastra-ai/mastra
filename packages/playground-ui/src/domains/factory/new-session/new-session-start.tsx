import { NewSessionActivity } from './new-session-activity';
import { NewSessionStartLayout } from './new-session-start-layout';
import { NewSessionStarters } from './new-session-starters';

/**
 * A new session's empty thread. The host reads the data with `useWorkItemStarters`, `useBoardCatalog` and
 * `useFactoryActivity` from `@mastra/react/hooks/factory`, and puts the parts in the layout's slots:
 *
 * ```tsx
 * <NewSessionStart
 *   heading="What should we ship?"
 *   starters={<NewSessionStart.Starters board={board} counts={counts} countedAt={countedAt} />}
 *   activity={<NewSessionStart.Activity period={period} onPeriodChange={setPeriod} activity={activity} />}
 * />
 * ```
 */
export const NewSessionStart = Object.assign(NewSessionStartLayout, {
  Starters: NewSessionStarters,
  Activity: NewSessionActivity,
});
