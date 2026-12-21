import type { ReactNode } from 'react';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/ds/components/Tooltip';

/** A small mark before a thread's title: where it came from, who can see it or which agents are in it, named on hover and for screen readers. */
export function ThreadRowMarker({ label, children }: { label: string; children: ReactNode }) {
  return (
    <Tooltip>
      <TooltipTrigger render={<span className="flex shrink-0 text-placeholder" />} role="img" aria-label={label}>
        {children}
      </TooltipTrigger>
      <TooltipContent className="max-w-64">{label}</TooltipContent>
    </Tooltip>
  );
}
