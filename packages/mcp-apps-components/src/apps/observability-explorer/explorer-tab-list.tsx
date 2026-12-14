import { TabList, Tab } from '@mastra/playground-ui/components/Tabs';
import { AppToolbar } from '../../shared/host';
import { VIEW_LABELS } from './view-labels';
import type { View } from './view-labels';

/** The tab row: one tab per view when there is more than one, and the app's toolbar at its end. */
export function ExplorerTabList({ views }: { views: View[] }) {
  return (
    <div className="flex items-center justify-between gap-2 pr-2">
      {views.length > 1 ? (
        <TabList>
          {views.map(view => (
            <Tab key={view} value={view}>
              {VIEW_LABELS[view]}
            </Tab>
          ))}
        </TabList>
      ) : (
        <span />
      )}
      <AppToolbar />
    </div>
  );
}
