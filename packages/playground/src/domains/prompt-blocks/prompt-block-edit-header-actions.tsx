import { PromptBlockVersionComboboxSkeleton } from '@mastra/playground-ui/domains/prompt-blocks';
import { useStoredPromptBlock } from '@mastra/react/hooks/prompt-blocks';
import { PromptBlockVersionMenu } from './prompt-block-version-menu';
import { StudioDeletePromptBlockAction } from './studio-delete-prompt-block-action';
import { CmsEditHeaderActions } from '@/domains/cms/components/cms-edit-header-actions';
import { useIsCmsAvailable } from '@/domains/cms/hooks/use-is-cms-available';

/** The edit page's header actions: the draft badge, the version menu and, with the CMS, delete. */
export function PromptBlockEditHeaderActions({ blockId }: { blockId: string }) {
  const { data: block, isPending } = useStoredPromptBlock({ blockId, status: 'draft' });
  const { isCmsAvailable } = useIsCmsAvailable();

  if (isPending) return <PromptBlockVersionComboboxSkeleton variant="ghost" />;
  // Without the block there is nothing to act on: the body says why, a failed load or no such block.
  if (!block) return null;

  return (
    <CmsEditHeaderActions hasDraft={block.hasDraft === true}>
      <PromptBlockVersionMenu blockId={blockId} activeVersionId={block.activeVersionId} />
      {isCmsAvailable && <StudioDeletePromptBlockAction blockId={blockId} blockName={block.name} />}
    </CmsEditHeaderActions>
  );
}
