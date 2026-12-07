import { promptBlockHasDraft } from '@mastra/playground-ui/domains/prompt-blocks';
import { useStoredPromptBlock } from '@mastra/react/hooks/prompt-blocks';
import { PromptBlockVersionMenu } from './prompt-block-version-menu';
import { StudioDeletePromptBlockAction } from './studio-delete-prompt-block-action';
import { usePromptBlockLatestVersionId } from './use-prompt-block-latest-version-id';
import { CmsEditHeaderActions } from '@/domains/cms/components/cms-edit-header-actions';
import { useIsCmsAvailable } from '@/domains/cms/hooks/use-is-cms-available';

/** The edit page's header actions: the draft badge, the version menu and, with the CMS, delete. */
export function PromptBlockEditHeaderActions({ blockId }: { blockId: string }) {
  const { data: block } = useStoredPromptBlock({ blockId, status: 'draft' });
  const latestVersionId = usePromptBlockLatestVersionId(blockId);
  const { isCmsAvailable } = useIsCmsAvailable();

  // The body shows the block loading, or why it can't be shown.
  if (!block) return null;

  return (
    <CmsEditHeaderActions hasDraft={promptBlockHasDraft(block.activeVersionId, latestVersionId)}>
      <PromptBlockVersionMenu blockId={blockId} activeVersionId={block.activeVersionId} />
      {isCmsAvailable && <StudioDeletePromptBlockAction blockId={blockId} blockName={block.name} />}
    </CmsEditHeaderActions>
  );
}
