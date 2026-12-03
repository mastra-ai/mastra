import type { BoardContentActions } from '@mastra/playground-ui/domains/factory';
import {
  useDeleteWorkItemMutation,
  useFactoryDecisionAction,
  useTransitionWorkItemMutation,
  useUpdateWorkItemMutation,
  useUpsertWorkItemMutation,
} from '@mastra/react/hooks/factory';
import { useMemo } from 'react';

/** The writes a person makes from a board, through the Factory hooks. */
export type BoardWrites = Omit<BoardContentActions, 'loadMore'>;

/** The board's writes, and each card moving now to the stage it is moving to. */
export function useBoardWrites(
  factoryProjectId: string,
  currentUserId: string | undefined,
): { writes: BoardWrites; evaluatingStages: ReadonlyMap<string, string> } {
  const transition = useTransitionWorkItemMutation(factoryProjectId, currentUserId);
  const create = useUpsertWorkItemMutation(factoryProjectId);
  const update = useUpdateWorkItemMutation(factoryProjectId);
  const remove = useDeleteWorkItemMutation(factoryProjectId);
  const approve = useFactoryDecisionAction(factoryProjectId, 'approve');
  const dismiss = useFactoryDecisionAction(factoryProjectId, 'dismiss');
  const retry = useFactoryDecisionAction(factoryProjectId, 'retry');
  const evaluatingStages = useMemo(
    () => new Map(transition.pendingTransitions.map(({ itemId, stage }) => [itemId, stage])),
    [transition.pendingTransitions],
  );
  return {
    writes: {
      transition: transition.mutateAsync,
      createItem: ({ title, board }) => create.mutateAsync({ source: 'manual', sourceKey: null, title, board }),
      updateItem: (id, patch) => update.mutateAsync({ id, patch }),
      removeItem: id => remove.mutateAsync(id),
      approveDecision: approve.mutateAsync,
      dismissDecision: dismiss.mutateAsync,
      retryDecision: retry.mutateAsync,
    },
    evaluatingStages,
  };
}
