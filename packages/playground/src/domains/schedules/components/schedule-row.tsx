import type { ScheduleResponse } from '@mastra/client-js';
import { DataList } from '@mastra/playground-ui/components/DataList';
import type { useDataListKeyboard } from '@mastra/playground-ui/components/DataList';
import { RelativeTimestamp } from '@mastra/playground-ui/components/RelativeTimestamp';
import { Txt } from '@mastra/playground-ui/components/Txt';
import { useLinkComponent } from '@mastra/playground-ui/lib/framework';
import { ScheduleStatusText } from './schedule-status-badge';
import { WorkflowRunStatusInline } from './workflow-run-status-inline';

export interface ScheduleRowProps {
  schedule: ScheduleResponse;
  rowProps: ReturnType<ReturnType<typeof useDataListKeyboard>['getRowProps']>;
}

export function ScheduleRow({ schedule, rowProps }: ScheduleRowProps) {
  const { paths, Link } = useLinkComponent();

  return (
    <DataList.RowLink to={paths.scheduleLink(schedule.id)} LinkComponent={Link} {...rowProps}>
      <DataList.NameCell>{schedule.workflowId ?? schedule.agentId}</DataList.NameCell>
      <DataList.Cell className="min-w-0">
        <Txt as="span" variant="body-sm" tone="muted" font="mono" truncate className="block" title={schedule.id}>
          {schedule.id}
        </Txt>
      </DataList.Cell>
      <DataList.Cell>
        <span className="inline-flex items-center gap-2 whitespace-nowrap">
          <Txt as="span" variant="caption" font="mono">
            {schedule.cron ?? (schedule.runAt ? `once @ ${new Date(schedule.runAt).toLocaleString()}` : '—')}
          </Txt>
          {schedule.timezone ? (
            <Txt as="span" variant="meta" tone="muted">
              {schedule.timezone}
            </Txt>
          ) : null}
        </span>
      </DataList.Cell>
      <DataList.Cell>
        <ScheduleStatusText status={schedule.status} />
      </DataList.Cell>
      <DataList.Cell>{schedule.nextFireAt ? <RelativeTimestamp value={schedule.nextFireAt} /> : '—'}</DataList.Cell>
      <DataList.Cell>
        {schedule.lastRun ? (
          <span className="inline-flex items-center gap-2 whitespace-nowrap">
            <WorkflowRunStatusInline status={schedule.lastRun.status} />
            {schedule.lastFireAt ? (
              <Txt as="span" variant="caption" tone="muted">
                <RelativeTimestamp value={schedule.lastFireAt} />
              </Txt>
            ) : null}
          </span>
        ) : schedule.lastFireAt ? (
          <RelativeTimestamp value={schedule.lastFireAt} />
        ) : (
          <span className="text-muted-foreground">Never</span>
        )}
      </DataList.Cell>
    </DataList.RowLink>
  );
}
