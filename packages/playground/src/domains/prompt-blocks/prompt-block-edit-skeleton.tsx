import { PromptBlockEdit, PromptBlockEditLayout } from '@mastra/playground-ui/domains/prompt-blocks';
import { StudioPromptBlockUsedBy } from './studio-prompt-block-used-by';

/** The editor in its loading shape, while the block or the picked version loads. Used by loads meanwhile. */
export function PromptBlockEditSkeleton({ blockId }: { blockId: string }) {
  return (
    <PromptBlockEditLayout
      sidebar={
        <>
          <PromptBlockEdit.DetailsSkeleton />
          <PromptBlockEdit.VariablesSkeleton />
          <StudioPromptBlockUsedBy blockId={blockId} />
        </>
      }
      actions={<PromptBlockEdit.SaveActionsSkeleton />}
      content={<PromptBlockEdit.ContentSkeleton />}
    />
  );
}
