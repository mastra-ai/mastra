import type { ReactNode } from 'react';
import { Tab, TabList, Tabs } from '@/ds/components/Tabs';
import { Txt } from '@/ds/components/Txt';
import { IconChatBubbles } from '@/ds/icons/central/IconChatBubbles';
import { IconGanttChart } from '@/ds/icons/central/IconGanttChart';
import { Icon } from '@/ds/icons/Icon';
import { TraceIcon } from '@/ds/icons/TraceIcon';

export type ObservabilityView = 'traces' | 'spans' | 'threads';

const DEFAULT_VIEWS: ObservabilityView[] = ['traces', 'spans'];

const VIEW_TABS: Record<ObservabilityView, { icon: ReactNode; label: string }> = {
  traces: { icon: <TraceIcon />, label: 'Traces' },
  spans: { icon: <IconGanttChart />, label: 'Spans' },
  threads: { icon: <IconChatBubbles />, label: 'Threads' },
};

export interface TracesSpansSwitchProps {
  current: ObservabilityView;
  /** The views to offer, in order. Defaults to traces and spans. */
  views?: ObservabilityView[];
  onViewChange: (view: ObservabilityView) => void;
}

/** Page tabs between the observability lists. The host decides what switching a view does. */
export function TracesSpansSwitch({ current, views, onViewChange }: TracesSpansSwitchProps) {
  return (
    <nav aria-label="Observability views">
      <ViewTabs current={current} views={views} onViewChange={onViewChange} />
    </nav>
  );
}

function ViewTabs({ current, views = DEFAULT_VIEWS, onViewChange }: TracesSpansSwitchProps) {
  return (
    <Tabs value={current} defaultTab={current} onValueChange={onViewChange}>
      <TabList variant="pill-ghost">
        {views.map(view => (
          <Tab key={view} value={view}>
            <Icon size="xs">{VIEW_TABS[view].icon}</Icon>
            <Txt variant="caption" className="text-inherit">
              {VIEW_TABS[view].label}
            </Txt>
          </Tab>
        ))}
      </TabList>
    </Tabs>
  );
}

const noop = () => {};

export type TracesSpansSwitchSkeletonProps = Partial<Pick<TracesSpansSwitchProps, 'current' | 'views'>>;

/**
 * The switch while the store capabilities that decide its views load: the same tabs over the
 * default views, inert, so the header looks the same once they arrive.
 */
export function TracesSpansSwitchSkeleton({ current = 'traces', views }: TracesSpansSwitchSkeletonProps) {
  return (
    <div role="status" aria-label="Loading views">
      <div inert>
        <ViewTabs current={current} views={views} onViewChange={noop} />
      </div>
    </div>
  );
}
