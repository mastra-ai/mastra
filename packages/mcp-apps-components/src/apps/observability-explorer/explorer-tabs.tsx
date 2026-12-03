import { Tabs, TabContent } from '@mastra/playground-ui/components/Tabs';
import type { App } from '@modelcontextprotocol/ext-apps';
import { useState } from 'react';
import { AppState } from '../../shared/host';
import { ExplorerTabList } from './explorer-tab-list';
import { LogsTab } from './logs-tab';
import { MetricsTab } from './metrics-tab';
import type { Drilldown } from './metrics-tab';
import type { Opened } from './opened';
import { decodeTraceFilters } from './opened-filters';
import { OpenedQueryBar } from './opened-query-bar';
import { SpansTab } from './spans-tab';
import { ThreadsTab } from './threads-tab';
import { TracesTab } from './traces-tab';
import { VIEW_LABELS } from './view-labels';
import type { View } from './view-labels';

export type ExplorerTabsProps = {
  app: App;
  opened: Opened;
  /** The views offered, in tab order. */
  views: View[];
  onClearQuery: () => void;
};

/** The views as tabs, opened on the opening tool's one. Metrics drilldowns switch to traces or logs, on their filters. */
export function ExplorerTabs({ app, opened, views, onClearQuery }: ExplorerTabsProps) {
  const [view, setView] = useState<View>(opened.view);
  // Each drilldown remounts its tab on the new filters.
  const [traces, setTraces] = useState({ key: 0, filters: opened.filters });
  const [logs, setLogs] = useState({ key: 0, params: opened.logParams });
  const current = views.includes(view) ? view : 'traces';
  const logFilter = opened.filter?.logs;

  const drilldown = ({ to, params }: Drilldown) => {
    if (to === 'traces') setTraces(t => ({ key: t.key + 1, filters: decodeTraceFilters(params) }));
    else setLogs(l => ({ key: l.key + 1, params: params.toString() }));
    setView(to);
  };

  return (
    <AppState
      context={`They're on its ${VIEW_LABELS[current]} tab.`}
      studioPath={current === 'traces' || current === 'logs' ? undefined : `/${current}`}
    >
      <Tabs value={current} onValueChange={setView} defaultTab="traces" className="flex min-h-0 flex-1 flex-col">
        <ExplorerTabList views={views} />
        <TabContent value="traces" className="min-h-0 flex-1 overflow-auto">
          <TracesTab key={traces.key} app={app} opened={opened} filters={traces.filters} onClearQuery={onClearQuery} />
        </TabContent>
        {views.includes('spans') && (
          <TabContent value="spans" className="min-h-0 flex-1 overflow-auto">
            <SpansTab app={app} />
          </TabContent>
        )}
        {views.includes('threads') && (
          <TabContent value="threads" className="min-h-0 flex-1 overflow-auto">
            <ThreadsTab />
          </TabContent>
        )}
        {views.includes('logs') && (
          <TabContent value="logs" className="min-h-0 flex-1 overflow-auto">
            <LogsTab
              key={logs.key}
              app={app}
              initialParams={logs.params}
              banner={logFilter && <OpenedQueryBar query={logFilter} onClear={onClearQuery} />}
            />
          </TabContent>
        )}
        {views.includes('metrics') && (
          <TabContent value="metrics" className="min-h-0 flex-1 overflow-auto">
            <MetricsTab onDrilldown={drilldown} logs={views.includes('logs')} opening={opened.metrics} />
          </TabContent>
        )}
      </Tabs>
    </AppState>
  );
}
