import { Drawer as DrawerPrimitive } from '@base-ui/react/drawer';
import type { ReactNode, Ref } from 'react';

import { useDataPanelVariant } from './data-panel-context';
import { cn } from '@/lib/utils';

export interface DataPanelContentProps {
  children: ReactNode;
  ref?: Ref<HTMLDivElement>;
  /** Placement of the scroll container (its size or margins). */
  className?: string;
  /** No padding, for a view that brings its own or runs to the panel's edges (a table, a span tree). */
  flush?: boolean;
  /** Stacks the body's blocks 16px apart and insets them 12px on the sides, in line with the header's heading.
   * By default the body is a plain 8px-padded scroll area. */
  blocks?: boolean;
}

const CONTENT_CLASSES = 'min-h-0 flex-1 overflow-y-auto';

function contentClasses({ flush, blocks }: Pick<DataPanelContentProps, 'flush' | 'blocks'>) {
  return cn(
    CONTENT_CLASSES,
    // `px-3`: the header's `px-2` plus the heading's `px-1`, so title and body share a left edge.
    flush ? 'p-0' : blocks ? 'flex flex-col gap-4 px-3 py-2' : 'p-2',
  );
}

// In the drawer variant, `DrawerPrimitive.Content` marks the region as swipe-exempt
// so scrolling or selecting text inside the panel body doesn't start a
// swipe-to-dismiss. The inline variant has no drawer, so a plain div is enough.
export function DataPanelContent({ children, ref, className, flush = false, blocks = false }: DataPanelContentProps) {
  const variant = useDataPanelVariant();

  if (variant === 'inline') {
    return (
      <div ref={ref} className={cn(contentClasses({ flush, blocks }), className)}>
        {children}
      </div>
    );
  }

  return (
    <DrawerPrimitive.Content ref={ref} className={cn(contentClasses({ flush, blocks }), className)}>
      {children}
    </DrawerPrimitive.Content>
  );
}
