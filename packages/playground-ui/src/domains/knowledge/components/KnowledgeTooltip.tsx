import type { ReactElement, ReactNode } from 'react';

import { Tooltip, TooltipContent, TooltipTrigger } from '@/ds/components/Tooltip/tooltip';

/** Without a label the trigger renders the same and nothing opens, so a label can come and go without a remount. */
export function KnowledgeTooltip({ label, children }: { label?: ReactNode; children: ReactElement }) {
  return (
    <Tooltip disabled={label === undefined}>
      <TooltipTrigger render={children} />
      <TooltipContent>{label}</TooltipContent>
    </Tooltip>
  );
}
