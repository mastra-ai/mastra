import type { ReactNode } from 'react';
import { textTones } from '@/ds/primitives/text';
import { cn } from '@/lib/utils';

export interface DataPanelSectionHeadingProps {
  /** Optional leading icon. Rendered before `children` and sized via `[&>svg]:size-icon-sm`. */
  icon?: ReactNode;
  className?: string;
  /** `destructive` for a section that holds what went wrong (failed items, regressions). Defaults to `muted`. */
  tone?: 'muted' | 'destructive';
  children: ReactNode;
}

/**
 * Section heading inside a DataPanel.Content (e.g. above a code block or a key-values list).
 * Used by `DataCodeSection` and any consumer that needs a matching small-caps label.
 */
export function DataPanelSectionHeading({ icon, className, tone = 'muted', children }: DataPanelSectionHeadingProps) {
  return (
    <div
      className={cn(
        'flex items-center gap-1.5 text-caption tracking-widest uppercase [&>svg]:size-icon-sm',
        textTones[tone],
        className,
      )}
    >
      {icon}
      {children}
    </div>
  );
}
