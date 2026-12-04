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

function ViewTabs({
  current,
  views,
  onViewChange,
}: {
  current: ObservabilityView;
  views: ObservabilityView[];
  onViewChange?: (view: ObservabilityView) => void;
}) {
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

/** Page tabs between the observability lists. The host decides what switching a view does. */
export function TracesSpansSwitch({ current, views = DEFAULT_VIEWS, onViewChange }: TracesSpansSwitchProps) {
  return (
    <nav aria-label="Observability views">
      <ViewTabs current={current} views={views} onViewChange={onViewChange} />
    </nav>
  );
}

export interface TracesSpansSwitchSkeletonProps {
  /** The open view, selected as it will be once the switch shows. */
  current?: ObservabilityView;
  /** The views the host expects to offer (e.g. from its features), so the tabs show at their final size. */
  views?: ObservabilityView[];
}

/**
 * Holds the tabs' place while the store capabilities that decide whether they show are loading: the tabs the
 * host expects, inert until they resolve.
 */
export function TracesSpansSwitchSkeleton({
  current = 'traces',
  views = DEFAULT_VIEWS,
}: TracesSpansSwitchSkeletonProps) {
  return (
    <div role="status" aria-label="Loading views" inert>
      <ViewTabs current={current} views={views} />
    </div>
  );
}
