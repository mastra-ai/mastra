import type { DraggableProvidedDragHandleProps } from '@hello-pangea/dnd';
import type { ReactNode } from 'react';
import { useAgentCMSBlocksContext } from './agent-cms-blocks-context';
import { BlockShell } from './block-shell';
import { blockIndex, blockLabel } from './instruction-block-list';
import type { RefInstructionBlock } from './types';
import { ContentBlock } from '@/ds/components/ContentBlocks';

/** A reference's draggable surface, shared by the reference and its loading, error and missing states. */
export function RefBlockFrame({
  block,
  actions,
  children,
}: {
  block: RefInstructionBlock;
  actions?: ReactNode;
  children: ReactNode;
}) {
  const { items, readOnly } = useAgentCMSBlocksContext();
  const index = blockIndex(items, block.id);

  return (
    <ContentBlock index={index} draggableId={block.id} className="group/block mb-2">
      {(dragHandleProps: DraggableProvidedDragHandleProps | null) => (
        <BlockShell
          label={blockLabel(index)}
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
