import type { ModelPack, ModelSelectionRequest } from '@mastra/client-js';
import type { ThinkingLevelSetting } from '@mastra/core/llm/reasoning';
import type { ChatModelCatalog } from '@mastra/react/hooks/factory';
import { createContext } from 'react';

export interface ChatModelsApi {
  activeModelId: string | undefined;
  fallbackModelId?: string;
  modelPacks: readonly ModelPack[];
  defaultModelPack: ModelPack | undefined;
  selectedPack: ModelPack | undefined;
  /** Set where a send carries one model, so a pack runs only its first model; the picker says so. */
  packsRunFirstModelOnly?: boolean;
  selection: ModelSelectionRequest;
  selectedThinkingLevel: ThinkingLevelSetting | undefined;
  switching: boolean;
  isLoading: boolean;
  error: Error | undefined;
  /** Absent when the host can't switch models; the picker is read-only. */
  select?: (selection: ModelSelectionRequest) => Promise<void>;
  /** Absent until the engine knows who pays for the chat, and on engines without a model catalog. */
  catalog?: ChatModelCatalog;
}

export const ChatModelsContext = createContext<ChatModelsApi | null>(null);
