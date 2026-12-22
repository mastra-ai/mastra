import {
  PromptBlockVersionCombobox,
  PromptBlockVersionComboboxError,
  PromptBlockVersionComboboxSkeleton,
} from '@mastra/playground-ui/domains/prompt-blocks';
import { usePromptBlockVersions } from '@mastra/react/hooks/prompt-blocks';
import { PROMPT_BLOCK_VERSIONS_PARAMS } from './prompt-block-versions-params';
import { usePromptBlockVersionParam } from './use-prompt-block-version-param';

export interface PromptBlockVersionMenuProps {
  blockId: string;
  activeVersionId?: string;
}

/** The edit page's version menu, loading the block's versions and picking one in the URL. */
export function PromptBlockVersionMenu({ blockId, activeVersionId }: PromptBlockVersionMenuProps) {
  const { data, isPending } = usePromptBlockVersions({ blockId, params: PROMPT_BLOCK_VERSIONS_PARAMS });
  const { versionId, pickVersion } = usePromptBlockVersionParam();

  if (isPending) return <PromptBlockVersionComboboxSkeleton variant="ghost" />;
  // A failed refetch keeps the versions it already has.
  if (!data) return <PromptBlockVersionComboboxError variant="ghost" />;

  return (
    <PromptBlockVersionCombobox
      versions={data.versions}
      value={versionId ?? ''}
      onValueChange={pickVersion}
      variant="ghost"
      activeVersionId={activeVersionId}
    />
  );
}
