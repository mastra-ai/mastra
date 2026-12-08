import type { ReactNode } from 'react';

import { Button } from '../../../ds/components/Button';
import { Txt } from '../../../ds/components/Txt';
import { MemoryIcon } from '../../../ds/icons/MemoryIcon';
import { IconArrowLeft } from '@/ds/icons/central/IconArrowLeft';

export interface MemoryStudioPanelProps {
  /** Goes back to the memory view the panel opened from. */
  onClose: () => void;
  /** The panel body: `MemoryStudioPanelContent`, or its skeleton or error while the data is not there. */
  children: ReactNode;
}

/** The observational memory panel: a header with the way back, over the body the host picks. */
export function MemoryStudioPanel({ onClose, children }: MemoryStudioPanelProps) {
  return (
    <div className="flex size-full flex-col overflow-hidden">
      <div className="flex min-h-12 shrink-0 items-center gap-2 border-b border-border px-3">
        <Button type="button" variant="ghost" size="icon-sm" tooltip="Back to memory" onClick={onClose}>
          <IconArrowLeft />
        </Button>
        <span className="flex min-w-0 items-center gap-1.5 text-foreground">
          <MemoryIcon className="size-icon-md shrink-0" />
          <Txt as="span" variant="column">
            Observational memory
          </Txt>
        </span>
      </div>
      {children}
    </div>
  );
}
