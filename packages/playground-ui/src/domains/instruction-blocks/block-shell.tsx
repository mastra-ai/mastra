import type { DraggableProvidedDragHandleProps } from '@hello-pangea/dnd';
import type { ReactNode } from 'react';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/ds/components/Tooltip';
import { IconDotGrid2x3 } from '@/ds/icons/central/IconDotGrid2x3';
import { Icon } from '@/ds/icons/Icon';
import { controlStateColorTransition } from '@/ds/primitives/transitions';
import { quietTextHover } from '@/ds/primitives/typography';
import { cn } from '@/utils/cn';

const revealed =
  'opacity-0 transition-opacity duration-150 group-focus-within/shell:opacity-100 group-hover/shell:opacity-100 group-data-dragging/block:opacity-100 has-data-popup-open:opacity-100 motion-reduce:transition-none';

/**
 * One instruction block's surface. Its left padding holds the drag handle, so the surface a pointer reveals is the
 * thing that moves, and it lifts off the page while it's dragged. The text inside still lines up with the page
 * because the host gives the list a matching gutter (`pl-8`).
 */
export function BlockShell({
  label,
  dragHandleProps,
  inset,
  readOnly,
  actions,
  children,
}: {
  label: string;
  dragHandleProps?: DraggableProvidedDragHandleProps | null;
  /** A shared prompt sits on a tinted surface; a text block shows one only on hover. */
  inset?: boolean;
  readOnly?: boolean;
  /** Shown at the top right while the block is hovered or focused. */
  actions?: ReactNode;
  children: ReactNode;
}) {
  return (
    <div
      className={cn(
        'group/shell relative -mr-2 -ml-8 rounded-lg py-2 pr-2 pl-8 transition-colors duration-150 motion-reduce:transition-none',
        inset ? 'bg-fill-subtle' : 'hover:bg-fill-subtle',
        'group-data-dragging/block:bg-card group-data-dragging/block:shadow-overlay',
      )}
    >
      {!readOnly && (
        <div
          {...dragHandleProps}
          aria-label={`Drag ${label}`}
          className={cn(
            'absolute top-2 left-1 flex size-6 cursor-grab items-center justify-center rounded-md active:cursor-grabbing',
            quietTextHover,
            controlStateColorTransition,
            revealed,
          )}
        >
          <Tooltip>
            <TooltipTrigger asChild>
              <Icon>
                <IconDotGrid2x3 />
              </Icon>
            </TooltipTrigger>
            <TooltipContent side="left">Drag to reorder</TooltipContent>
          </Tooltip>
        </div>
      )}
      {!readOnly && actions ? (
        <div className={cn('absolute top-1.5 right-1.5 z-10 flex items-center', revealed)}>{actions}</div>
      ) : null}
      {/* Room on the right for the actions, so the text never runs under them. */}
      <div className={readOnly ? undefined : 'pr-8'}>{children}</div>
    </div>
  );
}
