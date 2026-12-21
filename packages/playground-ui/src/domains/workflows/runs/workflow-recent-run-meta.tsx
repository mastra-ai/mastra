import { Metadata } from '@/ds/components/Metadata';
import { Txt } from '@/ds/components/Txt';
import { formatDate } from '@/utils/date-format';

export interface WorkflowRecentRunMetaProps {
  timestamp?: number;
  resourceId?: string;
}

/** When a run started and which resource it ran for, on one line under its id. */
export function WorkflowRecentRunMeta({ timestamp, resourceId }: WorkflowRecentRunMetaProps) {
  if (timestamp === undefined && !resourceId) return null;

  return (
    <Txt as="span" variant="meta" tone="muted" className="block w-full min-w-0">
      <Metadata singleLine>
        {timestamp !== undefined && (
          <Metadata.Item className="shrink-0">
            <time dateTime={new Date(timestamp).toISOString()}>{formatDate(timestamp, 'date-time')}</time>
          </Metadata.Item>
        )}
        {resourceId && <Metadata.Item title={`Resource ${resourceId}`}>{resourceId}</Metadata.Item>}
      </Metadata>
    </Txt>
  );
}
