import { ResizeHandleIndicator } from '@/ds/primitives/resize-handle-indicator';
import { cn } from '@/lib/utils';

export type SeparatorGripProps = {
  variant: 'line' | 'pill';
};

const stateClasses = {
  line: cn(
    'group-hover/separator:opacity-100',
    "group-data-[separator='hover']/separator:opacity-100",
    "group-data-[separator='active']/separator:via-foreground/45 group-data-[separator='active']/separator:opacity-100",
    'group-focus-visible/separator:via-border-focus group-focus-visible/separator:opacity-100',
  ),
  pill: cn(
    'group-hover/separator:h-12 group-hover/separator:w-1',
    "group-data-[separator='hover']/separator:h-12 group-data-[separator='hover']/separator:w-1",
    "group-data-[separator='active']/separator:h-12 group-data-[separator='active']/separator:w-1 group-data-[separator='active']/separator:bg-border-focus",
    'group-focus-visible/separator:bg-border-focus',
  ),
};

/**
 * A separator's hit area and indicator, inside a zero-width `group/separator` element that sets
 * `data-separator` to its state (`hover`, `active` while dragged).
 */
export const SeparatorGrip = ({ variant }: SeparatorGripProps) => (
  <span
    aria-hidden
    className="absolute -inset-x-1 inset-y-0 flex cursor-col-resize touch-none items-center justify-center"
  >
    <ResizeHandleIndicator variant={variant} className={stateClasses[variant]} />
  </span>
);
