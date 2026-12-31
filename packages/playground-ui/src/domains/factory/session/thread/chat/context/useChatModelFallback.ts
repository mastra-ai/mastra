import type { ModelSelectionRequest } from '@mastra/client-js';
import { useContext } from 'react';

import type { ChatModelsApi } from './ChatModelsContext';
import { ChatRuntimeContext } from './ChatRuntimeContext';

type ChatModelFallbackOptions = Pick<ChatModelsApi, 'selectedPack' | 'activeModelId'> & {
  pending: boolean;
  select?: (selection: ModelSelectionRequest) => Promise<unknown>;
};

/** Derives the picker override and clears the live fallback after the host saves a selection. */
export function useChatModelFallback({
  selectedPack,
  activeModelId,
  pending,
  select,
}: ChatModelFallbackOptions): Pick<ChatModelsApi, 'fallbackModelId' | 'select'> {
  const runtime = useContext(ChatRuntimeContext);
  const liveFallback = runtime?.fallbackModelId;
  const fallbackModelId =
    !pending && liveFallback !== activeModelId && selectedPack?.models.some(({ modelId }) => modelId === liveFallback)
      ? liveFallback
      : undefined;

  if (!select) return { fallbackModelId };

  return {
    fallbackModelId,
    select: async next => {
      await select(next);
      runtime?.clearModelFallback?.();
    },
  };
}
