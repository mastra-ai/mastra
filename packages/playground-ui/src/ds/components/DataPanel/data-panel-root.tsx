import * as React from 'react';

import { frameSurfaceStyle } from '@/ds/primitives/raised-surface';
import { cn } from '@/lib/utils';

export interface DataPanelProps {
  /** Accessible name (the visible title comes from `DataPanel.Heading`). */
  title: string;
  /** Accessible description. */
  description?: string;
  children: React.ReactNode;
  className?: string;
}

/**
 * A panel card in the normal document flow, docked beside the app frame. Mount/unmount it to show/hide it. It fills
 * its container's height, so give the parent a bounded height for `DataPanel.Content` to scroll. In a drawer, put
 * the `DataPanel` parts straight into `DrawerContent`, which is the card there.
 */
export function DataPanelRoot({ title, description, children, className }: DataPanelProps) {
  const descriptionId = React.useId();

  return (
    <section
      data-slot="data-panel"
      aria-label={title}
      aria-describedby={description ? descriptionId : undefined}
      // The edge comes from the surface's `--surface-rim` inset (no CSS border), like `MainCard`. `p-px` reserves that
      // rim pixel so the header divider doesn't paint over it. Docked beside the app frame, the card shares its rounding.
      className={cn(
        'flex size-full max-h-full min-h-0 flex-col overflow-hidden rounded-studio-frame p-px',
        frameSurfaceStyle,
        className,
      )}
    >
      {description && (
        <span id={descriptionId} className="sr-only">
          {description}
        </span>
      )}
      {children}
    </section>
  );
}
