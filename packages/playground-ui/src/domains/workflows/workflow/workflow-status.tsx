import { workflowStatusIconTone, workflowStatusTone } from '../workflow-status-tone';
import { WorkflowCard } from './workflow-card';
import { TripwireNotice } from '@/domains/chat/messages/tripwire-notice';
import { CodeEditor } from '@/ds/components/CodeEditor';
import { Txt } from '@/ds/components/Txt';
import { IconHourglass } from '@/ds/icons/central/IconHourglass';
import { IconLoadingCircle } from '@/ds/icons/central/IconLoadingCircle';
import { IconPause } from '@/ds/icons/central/IconPause';
import { IconShield2 } from '@/ds/icons/central/IconShield2';
import { CheckIcon } from '@/ds/icons/CheckIcon';
import { CrossIcon } from '@/ds/icons/CrossIcon';
import { Icon } from '@/ds/icons/Icon';

export interface TripwireInfo {
  reason?: string;
  retry?: boolean;
  metadata?: unknown;
  processorId?: string;
}

export interface WorkflowStatusProps {
  stepId: string;
  status: string;
  result: Record<string, unknown>;
  tripwire?: TripwireInfo;
}

export const WorkflowStatus = ({ stepId, status, result, tripwire }: WorkflowStatusProps) => {
  const isTripwire = status === 'tripwire';
  const iconTone = isTripwire ? 'warning' : workflowStatusIconTone[workflowStatusTone(status)];

  return (
    <WorkflowCard
      header={
        <div className="flex items-center gap-3">
          <Icon tone={iconTone}>
            {status === 'success' && <CheckIcon />}
            {status === 'failed' && <CrossIcon />}
            {status === 'tripwire' && <IconShield2 />}
            {status === 'suspended' && <IconPause />}
            {status === 'waiting' && <IconHourglass />}
            {status === 'running' && <IconLoadingCircle spin />}
          </Icon>
          <Txt as="span" variant="heading" tone="ink">
            {stepId.charAt(0).toUpperCase() + stepId.slice(1)}
          </Txt>
        </div>
      }
    >
      {isTripwire && tripwire ? (
        <TripwireNotice reason={tripwire.reason || 'Tripwire triggered'} tripwire={tripwire} />
      ) : (
        <CodeEditor data={result} />
      )}
    </WorkflowCard>
  );
};
