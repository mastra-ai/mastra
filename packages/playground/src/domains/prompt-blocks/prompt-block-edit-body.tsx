import { EmptyState } from '@mastra/playground-ui/components/EmptyState';
import { EmptyStateArt } from '@mastra/playground-ui/components/EmptyStateArt';
import { useStoredPromptBlock } from '@mastra/react/hooks/prompt-blocks';
import { is404NotFoundError } from '@mastra/react/hooks/query';
import { PromptBlockEditSkeleton } from './prompt-block-edit-skeleton';
import { PromptBlockEditor } from './prompt-block-editor';
import { PromptBlockVersionEditor } from './prompt-block-version-editor';
import { usePromptBlockVersionParam } from './use-prompt-block-version-param';
import { StudioLoadErrorState } from '@/domains/auth/components/studio-load-error-state';

/** The edit page's body: loads the block, then edits its latest version or the one picked in the URL. */
export function PromptBlockEditBody({ blockId }: { blockId: string }) {
  const { data: block, isPending, error, refetch, isRefetching } = useStoredPromptBlock({ blockId, status: 'draft' });
  const { versionId } = usePromptBlockVersionParam();

  if (isPending) return <PromptBlockEditSkeleton blockId={blockId} />;
  // A failed refetch keeps the block it already has; the server answers a missing block with a 404.
  if (!block && error) {
    return (
      <StudioLoadErrorState
        title={is404NotFoundError(error) ? 'Prompt block not found' : 'Couldn’t load this prompt block'}
        error={error}
        resource="this prompt block"
        art="prompts"
        onRetry={() => void refetch()}
        retrying={isRefetching}
      />
    );
  }
  if (!block) {
    return (
      <EmptyState
        variant="fill"
        layout="split"
        iconSlot={<EmptyStateArt name="not-a-member" />}
        titleSlot="Prompt block not found"
      />
    );
  }

  if (versionId) return <PromptBlockVersionEditor block={block} versionId={versionId} />;
  return <PromptBlockEditor block={block} />;
}
