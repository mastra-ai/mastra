import { BrandLoader } from '@mastra/playground-ui/components/BrandLoader';
import { EmptyState } from '@mastra/playground-ui/components/EmptyState';
import { useStoredPromptBlock } from '@mastra/react/hooks/prompt-blocks';
import { is404NotFoundError } from '@mastra/react/hooks/query';
import { PromptBlockVersionEditor } from './prompt-block-version-editor';
import { StudioPromptBlockEditContent } from './studio-prompt-block-edit-content';

export interface PromptBlockEditBodyProps {
  blockId: string;
  /** The version picked in the version menu; leave it out to edit the latest. */
  versionId?: string;
  onClearVersion: () => void;
}

/** The edit page's body: loads the block, then edits its latest or its picked version. */
export function PromptBlockEditBody({ blockId, versionId, onClearVersion }: PromptBlockEditBodyProps) {
  const { data: block, isPending, error } = useStoredPromptBlock({ blockId, status: 'draft' });

  if (isPending) return <BrandLoader fill />;
  // A failed refetch keeps the block it already has; the server answers a missing block with a 404.
  if (!block && error && !is404NotFoundError(error)) {
    return (
      <EmptyState
        variant="fill"
        tone="error"
        titleSlot="Couldn't load this prompt block"
        descriptionSlot={error.message}
      />
    );
  }
  if (!block) return <EmptyState variant="fill" titleSlot="Prompt block not found" />;

  if (versionId) {
    return <PromptBlockVersionEditor block={block} versionId={versionId} onClearVersion={onClearVersion} />;
  }
  return <StudioPromptBlockEditContent block={block} onClearVersion={onClearVersion} />;
}
