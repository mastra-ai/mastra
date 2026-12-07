import type { DraggableProvidedDragHandleProps } from '@hello-pangea/dnd';
import type { ReactNode } from 'react';
import { BlockShell } from './block-shell';
import type { AgentCMSRefBlockFrameProps } from './ref-block-slot-props';
import { ContentBlock } from '@/ds/components/ContentBlocks';
import { cn } from '@/utils/cn';

/** A reference's draggable surface, shared by the reference and its loading, error and missing states. */
export function RefBlockFrame({
  index,
  block,
  className,
  readOnly = false,
  actions,
  children,
}: AgentCMSRefBlockFrameProps & { actions?: ReactNode; children: ReactNode }) {
  return (
    <ContentBlock index={index} draggableId={block.id} className={cn('group/block mb-2', className)}>
      {(dragHandleProps: DraggableProvidedDragHandleProps | null) => (
        <BlockShell
          label={`Block ${index + 1}`}
          dragHandleProps={dragHandleProps}
          inset
          readOnly={readOnly}
          actions={actions}
        >
          {children}
        </BlockShell>
      )}
    </ContentBlock>
  );
}
