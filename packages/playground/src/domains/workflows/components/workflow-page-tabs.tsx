import { DisabledFeatureButton } from '@mastra/playground-ui/components/DisabledFeatureButton';
import { Tab, TabList, Tabs } from '@mastra/playground-ui/components/Tabs';
import { Txt } from '@mastra/playground-ui/components/Txt';
import { IconCalendarClock4 } from '@mastra/playground-ui/icons/central/IconCalendarClock4';
import { Icon } from '@mastra/playground-ui/icons/Icon';
import { TraceIcon } from '@mastra/playground-ui/icons/TraceIcon';
import { WorkflowIcon } from '@mastra/playground-ui/icons/WorkflowIcon';
import { useLinkComponent } from '@mastra/playground-ui/lib/framework';
import { useSchedules } from '@mastra/react/hooks/schedules';

export type WorkflowPageTab = 'graph' | 'traces' | 'schedules';

interface WorkflowPageTabsProps {
  workflowId: string;
  /** `'none'` leaves the bar unhighlighted. */
  activeTab: WorkflowPageTab | 'none';
  showObservability?: boolean;
}

function WorkflowTab({ value, icon, label }: { value: WorkflowPageTab; icon: React.ReactNode; label: string }) {
  return (
    <Tab value={value}>
      <Icon size="xs">{icon}</Icon>
      <Txt variant="caption" className="text-inherit">
        {label}
      </Txt>
    </Tab>
  );
}

export function WorkflowPageTabs({ workflowId, activeTab, showObservability = false }: WorkflowPageTabsProps) {
  const { navigate } = useLinkComponent();
  const { data: schedules, isSuccess: schedulesLoaded, isError: schedulesFailed } = useSchedules({ workflowId });
  const scheduleCount = schedules?.length ?? 0;

  const encodedWorkflowId = encodeURIComponent(workflowId);
  const hrefMap: Record<WorkflowPageTab, string> = {
    graph: `/workflows/${encodedWorkflowId}/graph`,
    traces: `/workflows/${encodedWorkflowId}/traces`,
    schedules: `/workflows/${encodedWorkflowId}/schedules`,
  };

  const handleTabChange = (value: WorkflowPageTab | 'none') => {
    if (value === 'none') return;
    navigate(hrefMap[value]);
  };

  // The Schedules tab waits for the schedules: a tab that showed while they load and then moved into a disabled button
  // would jump. Graph and Traces don't depend on it, so they render from the first frame. On the Schedules route, or
  // when availability is unknown (the request failed), the tab stays.
  const schedulesDisabled = schedulesLoaded && scheduleCount === 0 && activeTab !== 'schedules';
  const schedulesTab = activeTab === 'schedules' || schedulesFailed || (schedulesLoaded && scheduleCount > 0);

  return (
    <div className="flex min-w-0 items-center justify-between gap-2 p-1.5">
      <Tabs value={activeTab} defaultTab={activeTab} onValueChange={handleTabChange} className="min-w-0">
        <TabList variant="pill-ghost">
          <WorkflowTab value="graph" icon={<WorkflowIcon />} label="Graph" />
          {showObservability && <WorkflowTab value="traces" icon={<TraceIcon />} label="Traces" />}
          {schedulesTab && (
            <WorkflowTab
              value="schedules"
              icon={<IconCalendarClock4 />}
              label={scheduleCount > 0 ? `Schedules (${scheduleCount})` : 'Schedules'}
            />
          )}
        </TabList>
      </Tabs>
      {(!showObservability || schedulesDisabled) && (
        <div className="ml-auto flex shrink-0 items-center gap-0.5">
          {!showObservability && (
            <DisabledFeatureButton
              icon={<TraceIcon />}
              label="Traces"
              tooltipContent={
                <>
                  Add <code>@mastra/observability</code> to enable Traces.
                </>
              }
              docsHref="https://mastra.ai/docs/observability/overview"
            />
          )}
          {schedulesDisabled && (
            <DisabledFeatureButton
              icon={<IconCalendarClock4 />}
              label="Schedules"
              tooltipContent="Configure a schedule on this workflow to enable Schedules."
              docsHref="https://mastra.ai/docs/workflows/scheduled-workflows"
            />
          )}
        </div>
      )}
    </div>
  );
}
