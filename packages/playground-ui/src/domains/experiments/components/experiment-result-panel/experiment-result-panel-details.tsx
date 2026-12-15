'use client';

import { MetricRow } from '../comparison/metric-row';
import { useExperimentResultPanel } from './experiment-result-panel-context';
import { ReviewStatusBadge } from '@/domains/review/components/review-status-badge';
import { CopyButton } from '@/ds/components/CopyButton';
import { IconCalendar1 } from '@/ds/icons/central/IconCalendar1';
import { IconFingerPrint1 } from '@/ds/icons/central/IconFingerPrint1';
import { CircleDotIcon } from '@/ds/icons/CircleDotIcon';
import { formatDate } from '@/utils/date-format';
import { getShortId } from '@/utils/id';

/** The dataset item the result is for, when it ran and its review status. */
export function ExperimentResultPanelDetails() {
  const { result } = useExperimentResultPanel();
  return (
    <>
      <MetricRow
        metric={{
          id: 'item-id',
          icon: <IconFingerPrint1 />,
          label: 'Item Id',
          value: (
            <span className="flex items-center gap-1.5">
              <span className="font-mono" title={result.itemId}>
                {getShortId(result.itemId)}
              </span>
              <CopyButton content={result.itemId} tooltip="Copy item ID to clipboard" variant="link" />
            </span>
          ),
          delta: null,
        }}
      />
      {result.createdAt && (
        <MetricRow
          metric={{
            id: 'created',
            icon: <IconCalendar1 />,
            label: 'Created',
            value: formatDate(result.createdAt, 'date-time'),
            delta: null,
          }}
        />
      )}
      {result.status && (
        <MetricRow
          metric={{
            id: 'status',
            icon: <CircleDotIcon />,
            label: 'Status',
            value: <ReviewStatusBadge status={result.status} />,
            delta: null,
          }}
        />
      )}
    </>
  );
}
