import type { ScheduleTriggerResponse } from '@mastra/client-js';
import { DataList, useDataListKeyboard } from '@mastra/playground-ui/components/DataList';
import { Txt } from '@mastra/playground-ui/components/Txt';
import { useLinkComponent } from '@mastra/playground-ui/lib/framework';
import { ScheduleTriggerRow } from './schedule-trigger-row';

export interface ScheduleTriggersListProps {
  triggers: ScheduleTriggerResponse[];
  isLoading: boolean;
  workflowId?: string;
  hasNextPage?: boolean;
  isFetchingNextPage?: boolean;
  setEndOfListElement?: (el: HTMLDivElement | null) => void;
}

const COLUMNS = 'auto auto auto auto 1fr';

export function ScheduleTriggersList({
  triggers,
  isLoading,
  workflowId,
  hasNextPage,
  isFetchingNextPage,
  setEndOfListElement,
}: ScheduleTriggersListProps) {
  const { paths } = useLinkComponent();

  const runLink = (trigger: ScheduleTriggerResponse) =>
    workflowId && trigger.runId && trigger.outcome !== 'failed'
      ? paths.workflowRunLink(workflowId, trigger.runId)
      : undefined;
  // Only linked rows take part in keyboard navigation.
  const linkedTriggers = triggers.filter(trigger => runLink(trigger));
  const { containerRef, getRowProps } = useDataListKeyboard({ count: linkedTriggers.length });

  if (!isLoading && triggers.length === 0) {
    return (
      <div className="p-4">
        <Txt variant="body" tone="muted">
          No trigger history yet.
        </Txt>
      </div>
    );
  }

  return (
    <DataList columns={COLUMNS} className="min-w-0" scrollRef={containerRef}>
      <DataList.Top>
        <DataList.TopCell>Run</DataList.TopCell>
        <DataList.TopCell>Status</DataList.TopCell>
        <DataList.TopCell>Started</DataList.TopCell>
        <DataList.TopCell>Duration</DataList.TopCell>
        <DataList.TopCell> </DataList.TopCell>
      </DataList.Top>

      {isLoading ? (
        <DataList.LoadingRows label="Loading trigger history" />
      ) : (
        triggers.map(trigger => (
          <ScheduleTriggerRow
            key={`${trigger.scheduleId}-${trigger.runId}-${trigger.actualFireAt}`}
            trigger={trigger}
            runLink={runLink(trigger)}
            rowProps={getRowProps(linkedTriggers.indexOf(trigger))}
          />
        ))
      )}
      <DataList.NextPageLoading
        isLoading={isFetchingNextPage}
        hasMore={hasNextPage}
        setEndOfListElement={setEndOfListElement}
      />
    </DataList>
  );
}
