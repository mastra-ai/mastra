import type { DraggableProvidedDragHandleProps } from '@hello-pangea/dnd';
import type { ReactNode } from 'react';
import { useAgentCMSRefBlockContext } from './agent-cms-ref-block-context';
import { BlockShell } from './block-shell';
import { ContentBlock } from '@/ds/components/ContentBlocks';
import { cn } from '@/utils/cn';

/** A reference's draggable surface, shared by the reference and its loading, error and missing states. */
export function RefBlockFrame({ actions, children }: { actions?: ReactNode; children: ReactNode }) {
  const { index, block, className, readOnly } = useAgentCMSRefBlockContext();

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
