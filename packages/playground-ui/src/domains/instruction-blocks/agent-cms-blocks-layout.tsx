import type { ReactNode } from 'react';

export interface AgentCMSBlocksLayoutProps {
  /** The blocks: usually `AgentCMSBlocks.List`. */
  list: ReactNode;
  /** Under the blocks: usually `AgentCMSBlocks.AddMenu`, which shows nothing when the blocks are read-only. */
  addMenu?: ReactNode;
}

/**
 * Places the instruction blocks and the menu that adds one. Both sit in the gutter (`pl-8`) that holds each block's
 * drag handle, so the text lines up with the page.
 */
export function AgentCMSBlocksLayout({ list, addMenu }: AgentCMSBlocksLayoutProps) {
  return (
    <div className="flex flex-col">
      <div className="pr-2 pl-8">{list}</div>
      {addMenu && <div className="flex pr-2 pl-8">{addMenu}</div>}
    </div>
  );
}
