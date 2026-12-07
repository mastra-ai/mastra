import type { StoredPromptBlockResponse } from '@mastra/client-js';
import { PromptBlockEdit, PromptBlockEditLayout } from '@mastra/playground-ui/domains/prompt-blocks';
import { usePromptBlockVersion } from '@mastra/react/hooks/prompt-blocks';
import { PromptBlockEditor } from './prompt-block-editor';
import { StudioPromptBlockUsedBy } from './studio-prompt-block-used-by';
import { usePromptBlockVersionParam } from './use-prompt-block-version-param';

export interface PromptBlockVersionEditorProps {
  block: StoredPromptBlockResponse;
  versionId: string;
}

/** The prompt block editor on a picked version, loading it first. */
export function PromptBlockVersionEditor({ block, versionId }: PromptBlockVersionEditorProps) {
  const { data: version, isPending } = usePromptBlockVersion({ blockId: block.id, versionId });
  const { clearVersion } = usePromptBlockVersionParam();

  if (isPending) {
    return (
      <PromptBlockEditLayout
        sidebar={
          <>
            <PromptBlockEdit.DetailsSkeleton />
            <PromptBlockEdit.VariablesSkeleton />
            <StudioPromptBlockUsedBy blockId={block.id} />
          </>
        }
        content={<PromptBlockEdit.ContentSkeleton />}
      />
    );
  }
  // The server answers with the version or an error, so no version means it failed to load;
  // a failed refetch keeps the version it already has.
  if (!version) return <PromptBlockEdit.VersionError onViewLatest={clearVersion} />;

  return <PromptBlockEditor block={block} version={version} />;
}
