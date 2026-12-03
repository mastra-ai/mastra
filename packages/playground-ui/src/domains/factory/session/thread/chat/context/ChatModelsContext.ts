import type { ModelPack, ModelSelectionRequest } from '@mastra/client-js';
import type { ThinkingLevelSetting } from '@mastra/core/llm/reasoning';
import { createContext } from 'react';

export interface ChatModelsApi {
  activeModelId: string | undefined;
  fallbackModelId?: string;
  modelPacks: readonly ModelPack[];
  defaultModelPack: ModelPack | undefined;
  selectedPack: ModelPack | undefined;
  selection: ModelSelectionRequest;
  selectedThinkingLevel: ThinkingLevelSetting | undefined;
  switching: boolean;
  isLoading: boolean;
  error: Error | undefined;
  /** Absent when the host can't switch models; the picker is read-only. */
  select?: (selection: ModelSelectionRequest) => Promise<void>;
}

export const ChatModelsContext = createContext<ChatModelsApi | null>(null);
