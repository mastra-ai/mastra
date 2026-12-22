import { useIsMutating } from '@tanstack/react-query';

/** The mutation key every write to one stored prompt block carries: a save, a publish or a version publish. */
export const promptBlockWriteKey = (blockId: string | undefined) => ['prompt-block-write', blockId] as const;

/**
 * Whether a save, a publish or a version publish of the prompt block is on its way, wherever on the page it was
 * started. It survives the component that started it, so a page can hold off a second write until the first lands.
 */
export function usePromptBlockWritePending({ blockId }: { blockId: string }): boolean {
  return useIsMutating({ mutationKey: promptBlockWriteKey(blockId) }) > 0;
}
