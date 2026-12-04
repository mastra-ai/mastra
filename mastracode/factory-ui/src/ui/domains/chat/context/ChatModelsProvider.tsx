import { defaultModelPack } from '@internal/factory-contract';
import type { ModelPackSet, ModelSelectionRequest } from '@internal/factory-contract';
import type { ReactNode } from 'react';
import { useState } from 'react';

import { useDefaultModelQuery, useFallbackModelQuery } from '@mastra/react/hooks/factory';
import { usePendingSessionModel, useSetSessionModelMutation } from '../../../../hooks/useSessionModel';
import {
  DEFAULT_MODEL_SELECTION,
  selectionPack,
} from '@mastra/playground-ui/domains/factory/session/thread/chat/services/modelSelection';
import { routedModelDefaults } from '@mastra/playground-ui/domains/factory/session/thread/chat/context/chatDefaultModel';
import { ChatModelsContext } from '@mastra/playground-ui/domains/factory/session/thread/chat/context/ChatModelsContext';
import type { ChatModelsApi } from '@mastra/playground-ui/domains/factory/session/thread/chat/context/ChatModelsContext';
import { useChatModelFallback } from '@mastra/playground-ui/domains/factory/session/thread/chat/context/useChatModelFallback';
import { useChatConnection } from '@mastra/playground-ui/domains/factory/session/thread/chat/context/useChatConnection';
import { useChatSessionContext } from '@mastra/playground-ui/domains/factory/session/thread/chat/context/useChatSessionContext';

import { useChatModelScope } from '../hooks/useChatModelScope';

/** One provider for a draft and its thread, so a Start keeps the picked model on screen. */
export function ChatModelsProvider({
  children,
  initialDraftSelection,
}: {
  children: ReactNode;
  initialDraftSelection?: ModelSelectionRequest;
}) {
  const { draftSessionId } = useChatSessionContext();
  const [draftSelection, setDraftSelection] = useState(initialDraftSelection ?? DEFAULT_MODEL_SELECTION);
  const draft = useDraftModels(draftSelection, setDraftSelection);
  const live = useLiveModels(draft.activeModelId);
  return (
    <ChatModelsContext.Provider value={draftSessionId ? draft : { ...live, selection: draftSelection }}>
      {children}
    </ChatModelsContext.Provider>
  );
}

function useDraftModels(
  selection: ModelSelectionRequest,
  setSelection: (selection: ModelSelectionRequest) => void,
): ChatModelsApi {
  const { projectQuery, modelScope, catalogTarget, catalog } = useChatModelScope();
  const defaultModelQuery = useDefaultModelQuery();
  const fallbackModelQuery = useFallbackModelQuery(catalogTarget);
  const defaults = routedModelDefaults(modelScope, projectQuery.data, defaultModelQuery.data);
  const selectedPack = selectionPack(selection, defaults);
  const exactModelId = selection.kind === 'model' ? selection.modelId : undefined;
  const personalDefaultUsed = modelScope !== 'factory';
  const usesFallback = !selectedPack && !exactModelId;
  const activeModelId = selectedPack?.models[0]?.modelId ?? exactModelId ?? fallbackModelQuery.data;
  return {
    catalog,
    activeModelId,
    modelPacks: defaults.modelPacks,
    defaultModelPack: defaultModelPack(defaults),
    selectedPack,
    modelFallback: true,
    selection,
    selectedThinkingLevel:
      selectedPack?.models[0]?.thinkingLevel ?? (selection.kind === 'model' ? selection.thinkingLevel : undefined),
    switching: false,
    isLoading:
      projectQuery.isPending ||
      (personalDefaultUsed && defaultModelQuery.isPending) ||
      (usesFallback && fallbackModelQuery.isPending),
    error:
      projectQuery.error ??
      (personalDefaultUsed ? defaultModelQuery.error : null) ??
      (usesFallback ? fallbackModelQuery.error : null) ??
      undefined,
    select: async next => {
      setSelection(next);
    },
  };
}

function useLiveModels(draftModelId: string | undefined): Omit<ChatModelsApi, 'selection'> {
  const { sessionId, resourceId, sessionThreadId } = useChatSessionContext();
  const { state } = useChatConnection();
  const { catalogTarget, sessionModelsQuery, catalog: modelCatalog } = useChatModelScope();
  const catalog = sessionModelsQuery.data;
  const packSet: ModelPackSet = {
    modelPacks: catalog?.modelPacks ?? [],
    defaultModelPackId: catalog?.defaultModelPackId ?? null,
  };
  const { mutateAsync: setSessionModel } = useSetSessionModelMutation({
    resourceId,
    threadId: catalogTarget.threadId ?? sessionThreadId ?? sessionId,
    sessionId,
  });
  const pending = usePendingSessionModel(sessionId);
  const stored = catalog?.modelSelection;
  const selectedPack = pending
    ? selectionPack(pending, packSet)
    : stored?.kind === 'pack'
      ? packSet.modelPacks.find(pack => pack.id === stored.packId)
      : undefined;
  const pendingModel = pending?.kind === 'model' ? pending : undefined;
  // The model the session's board phase names, followed until a person picks another.
  const phaseModel = !pending && stored?.kind === 'model' ? stored : undefined;
  const activeModelId =
    selectedPack?.models[0]?.modelId ?? pendingModel?.modelId ?? phaseModel?.modelId ?? state?.modelId ?? draftModelId;
  const { fallbackModelId, select } = useChatModelFallback({
    selectedPack,
    activeModelId,
    pending: pending !== undefined,
    select: setSessionModel,
  });
  return {
    catalog: modelCatalog,
    activeModelId,
    fallbackModelId,
    modelPacks: packSet.modelPacks,
    defaultModelPack: defaultModelPack(packSet),
    selectedPack,
    modelFallback: true,
    selectedThinkingLevel:
      selectedPack?.models[0]?.thinkingLevel ?? pendingModel?.thinkingLevel ?? phaseModel?.thinkingLevel,
    switching: pending !== undefined,
    isLoading: sessionModelsQuery.isPending,
    error: sessionModelsQuery.error ?? undefined,
    select,
  };
}
