import {
  PromptBlockVersionCombobox,
  PromptBlockVersionComboboxError,
  PromptBlockVersionComboboxSkeleton,
} from '@mastra/playground-ui/domains/prompt-blocks';
import { usePromptBlockVersions } from '@mastra/react/hooks/prompt-blocks';
import { PROMPT_BLOCK_VERSIONS_PARAMS } from './prompt-block-versions-params';

export interface PromptBlockVersionMenuProps {
  blockId: string;
  /** The picked version's id; empty for the latest. */
  value: string;
  onValueChange: (versionId: string) => void;
  activeVersionId?: string;
}

/** The edit page's version menu, loading the block's versions. */
export function PromptBlockVersionMenu({
  blockId,
  value,
  onValueChange,
  activeVersionId,
}: PromptBlockVersionMenuProps) {
  const { data, isPending } = usePromptBlockVersions({ blockId, params: PROMPT_BLOCK_VERSIONS_PARAMS });

  if (isPending) return <PromptBlockVersionComboboxSkeleton variant="ghost" />;
  // A failed refetch keeps the versions it already has.
  if (!data) return <PromptBlockVersionComboboxError variant="ghost" />;

  return (
    <PromptBlockVersionCombobox
      versions={data.versions}
      value={value}
      onValueChange={onValueChange}
      variant="ghost"
      activeVersionId={activeVersionId}
    />
  );
}
