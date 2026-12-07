import type { PromptBlockVersionResponse, StoredPromptBlockResponse } from '@mastra/client-js';
import { PromptBlockEditContent } from '@mastra/playground-ui/domains/prompt-blocks';
import {
  useActivatePromptBlockVersion,
  usePublishPromptBlock,
  useStoredPromptBlockMutations,
} from '@mastra/react/hooks/prompt-blocks';
import { StudioPromptBlockUsedBy } from './studio-prompt-block-used-by';
import { usePromptBlockLatestVersionId } from './use-prompt-block-latest-version-id';

export interface StudioPromptBlockEditContentProps {
  block: StoredPromptBlockResponse;
  /** The picked version, loaded; leave it out to edit the latest. */
  version?: PromptBlockVersionResponse;
  onClearVersion: () => void;
}

/** The prompt block editor, saving and publishing through the stored prompt block API. */
export function StudioPromptBlockEditContent({ block, version, onClearVersion }: StudioPromptBlockEditContentProps) {
  const latestVersionId = usePromptBlockLatestVersionId(block.id);
  const { updateStoredPromptBlock } = useStoredPromptBlockMutations({ blockId: block.id });
  const publish = usePublishPromptBlock({ blockId: block.id });
  const activateVersion = useActivatePromptBlockVersion({ blockId: block.id });

  return (
    <PromptBlockEditContent
      block={block}
      version={version}
      latestVersionId={latestVersionId}
      onClearVersion={onClearVersion}
      onSaveDraft={async params => {
        await updateStoredPromptBlock.mutateAsync(params);
      }}
      onPublish={async params => {
        await publish.mutateAsync(params);
      }}
      onPublishVersion={async versionId => {
        await activateVersion.mutateAsync(versionId);
      }}
      usedBySlot={<StudioPromptBlockUsedBy blockId={block.id} />}
    />
  );
}
