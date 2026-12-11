import { Badge } from '@/ds/components/Badge';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/ds/components/Tooltip';
import { IconSquareBehindSquare1 } from '@/ds/icons/central/IconSquareBehindSquare1';
import { useCopyToClipboard } from '@/hooks/use-copy-to-clipboard';

/** The workflow's id as a badge that copies it, for use in code. */
export function WorkflowIdCopyBadge({ workflowId }: { workflowId: string }) {
  const { handleCopy } = useCopyToClipboard({ text: workflowId });

  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <button type="button" onClick={handleCopy} className="h-badge-default shrink-0">
          <Badge icon={<IconSquareBehindSquare1 />}>{workflowId}</Badge>
        </button>
      </TooltipTrigger>
      <TooltipContent>Copy workflow ID for use in code</TooltipContent>
    </Tooltip>
  );
}
