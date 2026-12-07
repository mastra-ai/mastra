import type { PromptBlockVersionResponse, StoredPromptBlockResponse } from '@mastra/client-js';
import {
  PromptBlockEdit,
  PromptBlockEditLayout,
  promptBlockHasDraft,
} from '@mastra/playground-ui/domains/prompt-blocks';
import { useLinkComponent } from '@mastra/playground-ui/lib/framework';
import {
  useActivatePromptBlockVersion,
  usePromptBlockWritePending,
  usePublishPromptBlock,
  useStoredPromptBlockMutations,
} from '@mastra/react/hooks/prompt-blocks';
import { StudioPromptBlockUsedBy } from './studio-prompt-block-used-by';
import { usePromptBlockLatestVersionId } from './use-prompt-block-latest-version-id';
import { usePromptBlockVersionParam } from './use-prompt-block-version-param';

export interface PromptBlockEditorProps {
  block: StoredPromptBlockResponse;
  /** The picked version, loaded; leave it out to edit the latest. */
  version?: PromptBlockVersionResponse;
}

/** The prompt block editor, saving and publishing through the stored prompt block API. */
export function PromptBlockEditor({ block, version }: PromptBlockEditorProps) {
  const { navigate, paths } = useLinkComponent();
  const { clearVersion } = usePromptBlockVersionParam();
  const latestVersionId = usePromptBlockLatestVersionId(block.id);
  // Read from the query client, so a write started before the person switched versions still holds the actions off.
  const writing = usePromptBlockWritePending({ blockId: block.id });
  const { updateStoredPromptBlock } = useStoredPromptBlockMutations({ blockId: block.id });
  const publish = usePublishPromptBlock({ blockId: block.id });
  const activateVersion = useActivatePromptBlockVersion({ blockId: block.id });

  // Until the newest version is known, the picked one can't be told apart from it.
  const isPreviousVersion = version !== undefined && latestVersionId !== undefined && version.id !== latestVersionId;

  return (
    <PromptBlockEdit key={`${block.id}:${version?.id ?? 'latest'}`} source={version ?? block}>
      <PromptBlockEditLayout
        sidebar={
          <>
            <PromptBlockEdit.Details />
            <PromptBlockEdit.Variables />
            <StudioPromptBlockUsedBy blockId={block.id} />
          </>
        }
        actions={
          <PromptBlockEdit.SaveActions
            hasDraft={promptBlockHasDraft(block.activeVersionId, latestVersionId)}
            disabled={writing}
            onSaveDraft={async params => {
              await updateStoredPromptBlock.mutateAsync(params);
            }}
            onPublish={async params => {
              await publish.mutateAsync(params);
              navigate(paths.promptBlocksLink());
            }}
          />
        }
        notice={
          isPreviousVersion && (
            <PromptBlockEdit.PreviousVersionNotice
              published={version.id === block.activeVersionId}
              disabled={writing}
              onViewLatest={clearVersion}
              onPublish={async () => {
                await activateVersion.mutateAsync(version.id);
                navigate(paths.promptBlocksLink());
              }}
            />
          )
        }
        content={<PromptBlockEdit.Content />}
      />
    </PromptBlockEdit>
  );
}
