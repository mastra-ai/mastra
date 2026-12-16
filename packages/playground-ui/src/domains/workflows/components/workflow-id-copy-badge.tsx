import { Badge } from '@/ds/components/Badge';
import { CopyIcon, CopyTooltip } from '@/ds/components/CopyButton';
import { useCopyToClipboard } from '@/hooks/use-copy-to-clipboard';

/** The workflow's id as a badge that copies it, for use in code. */
export function WorkflowIdCopyBadge({ workflowId }: { workflowId: string }) {
  const { status, handleCopy } = useCopyToClipboard({ text: workflowId, label: 'workflow ID' });

  return (
    <CopyTooltip status={status} label="workflow ID" tooltip="Copy workflow ID for use in code">
      <button type="button" onClick={handleCopy} className="h-badge-default shrink-0">
        <Badge icon={<CopyIcon status={status} />}>{workflowId}</Badge>
      </button>
    </CopyTooltip>
  );
}
