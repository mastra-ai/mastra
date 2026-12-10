import { DeletePromptBlockAction } from '@mastra/playground-ui/domains/prompt-blocks';
import { useStoredPromptBlockMutations } from '@mastra/react/hooks/prompt-blocks';

/** Deletes a stored prompt block, after the person confirms. */
export function StudioDeletePromptBlockAction({ blockId, blockName }: { blockId: string; blockName: string }) {
  const { deleteStoredPromptBlock } = useStoredPromptBlockMutations({ blockId });

  return (
    <DeletePromptBlockAction
      blockName={blockName}
      onDelete={async () => {
        await deleteStoredPromptBlock.mutateAsync();
      }}
    />
  );
}
