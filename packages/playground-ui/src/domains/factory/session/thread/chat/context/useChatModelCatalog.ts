import type { ChatModelCatalog } from '@mastra/react/hooks/factory';
import { useContext } from 'react';

import { ChatModelsContext } from './ChatModelsContext';
import { useSessionHost } from './SessionHostContext';
import { useChatSessionContext } from './useChatSessionContext';

/** Who pays for the chat's runs and the models it can pick; absent until the engine knows. */
export function useChatModelCatalog(): ChatModelCatalog | undefined {
  return useContext(ChatModelsContext)?.catalog;
}

/** The project whose models the chat runs on: the session's own, else the routed one. */
export function useChatModelFactoryId(): string | undefined {
  const { factoryProjectId } = useSessionHost();
  return useChatSessionContext().factorySessionState?.factoryProjectId ?? factoryProjectId;
}
