import { EmptyState } from '@mastra/playground-ui/components/EmptyState';
import { useStoredPromptBlock } from '@mastra/react/hooks/prompt-blocks';
import { is404NotFoundError } from '@mastra/react/hooks/query';
import { PromptBlockEditSkeleton } from './prompt-block-edit-skeleton';
import { PromptBlockEditor } from './prompt-block-editor';
import { PromptBlockVersionEditor } from './prompt-block-version-editor';
import { usePromptBlockVersionParam } from './use-prompt-block-version-param';

/** The edit page's body: loads the block, then edits its latest version or the one picked in the URL. */
export function PromptBlockEditBody({ blockId }: { blockId: string }) {
  const { data: block, isPending, error } = useStoredPromptBlock({ blockId, status: 'draft' });
  const { versionId } = usePromptBlockVersionParam();

  if (isPending) return <PromptBlockEditSkeleton blockId={blockId} />;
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

  if (versionId) return <PromptBlockVersionEditor block={block} versionId={versionId} />;
  return <PromptBlockEditor block={block} />;
}
