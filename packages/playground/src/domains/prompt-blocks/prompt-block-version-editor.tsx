import type { StoredPromptBlockResponse } from '@mastra/client-js';
import {
  PromptBlockEditContentError,
  PromptBlockEditContentSkeleton,
} from '@mastra/playground-ui/domains/prompt-blocks';
import { usePromptBlockVersion } from '@mastra/react/hooks/prompt-blocks';
import { StudioPromptBlockEditContent } from './studio-prompt-block-edit-content';

export interface PromptBlockVersionEditorProps {
  block: StoredPromptBlockResponse;
  versionId: string;
  onClearVersion: () => void;
}

/** The prompt block editor showing a picked version, loading it first. */
export function PromptBlockVersionEditor({ block, versionId, onClearVersion }: PromptBlockVersionEditorProps) {
  const { data: version, isPending } = usePromptBlockVersion({ blockId: block.id, versionId });

  if (isPending) return <PromptBlockEditContentSkeleton />;
  // The server answers with the version or an error, so no version means it failed to load;
  // a failed refetch keeps the version it already has.
  if (!version) return <PromptBlockEditContentError onClearVersion={onClearVersion} />;

  return <StudioPromptBlockEditContent block={block} version={version} onClearVersion={onClearVersion} />;
}
