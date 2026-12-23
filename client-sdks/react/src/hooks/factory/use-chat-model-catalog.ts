import type {
  FactoryModelScope,
  FactoryProjectPayload,
  ModelCatalogEntry,
  SessionModelCatalog,
} from '@mastra/client-js';
import type { UseQueryResult } from '@tanstack/react-query';
import { useMemo, useState } from 'react';

import { useAvailableModelsQuery, useSessionModelCatalogQuery } from './use-factory-web';
import type { AvailableModelsTarget, SessionModelCatalogTarget } from './use-factory-web';

/** The models a chat can pick and who pays for its runs. */
export interface ChatModelCatalog {
  /** Who pays for the chat's runs; absent when the project names no one. */
  modelScope?: SessionModelCatalog['modelScope'];
  /** The project's stored scope; `hybrid` sends card work to the organization's keys. */
  projectModelScope?: FactoryProjectPayload['modelScope'];
  /** The models the chat can pick, with their credentials and reasoning options. Absent until read. */
  models?: ModelCatalogEntry[];
  /** Why the models couldn't be read. */
  modelsError?: Error;
  /** The viewer's own models, which a session they take over would bill. Absent until read, or where no one can. */
  viewerModels?: ModelCatalogEntry[];
}

/** The chat a catalog is read for, as its engine knows it. */
export interface ChatModelCatalogChat {
  factoryId: string | undefined;
  kind: 'factory' | 'user';
  /**
   * Set while the chat is an unstarted draft, which has no session to read a catalog for. A session that takes
   * this id once the draft starts keeps the draft's catalog until its own arrives.
   */
  draftSessionId?: string;
  sessionId: string;
  resourceId: string;
  /** The displayed thread, which decides billing. */
  threadId: string;
  resourceReady: boolean;
  /** Read the viewer's own models too, for a viewer who may take the session over. */
  readViewerModels?: boolean;
}

/** The project's model settings, as the host read them. Absent on hosts without projects. */
export interface ChatModelProjectSettings {
  data?: Pick<FactoryProjectPayload, 'modelScope'>;
  isSuccess: boolean;
}

/** What `useChatModelCatalogRead` read: the payer, the catalog it reads, and the catalog once known. */
export interface ChatModelCatalogRead {
  modelScope: FactoryModelScope | undefined;
  catalogTarget: AvailableModelsTarget;
  /** The payer is still being read. */
  scopeLoading: boolean;
  sessionModelsQuery: UseQueryResult<SessionModelCatalog, Error>;
  catalog: ChatModelCatalog | undefined;
}

const NO_PROJECT_SETTINGS: ChatModelProjectSettings = { isSuccess: false };

/** The catalog an unstarted chat reads: the viewer's own models, or the Factory's. */
export function newChatCatalogTarget(
  chatScope: FactoryModelScope | undefined,
  factoryId: string | undefined,
): AvailableModelsTarget {
  return chatScope === 'user' ? { scope: 'user' } : { factoryProjectId: factoryId };
}

/**
 * Reads who pays for a chat's runs and the models it can pick. Live threads use the same
 * server-resolved owner and billing policy as model invocations. `catalog` is absent until
 * the payer is known. Both chat engines call it.
 */
export function useChatModelCatalogRead(
  chat: ChatModelCatalogChat,
  project: ChatModelProjectSettings = NO_PROJECT_SETTINGS,
): ChatModelCatalogRead {
  const { factoryId, kind, draftSessionId, sessionId, resourceId, threadId, resourceReady, readViewerModels } = chat;
  // The draft this chat showed last. Only the session that takes the draft's id is the draft started.
  const [shownDraftId, setShownDraftId] = useState(draftSessionId);
  if (draftSessionId && draftSessionId !== shownDraftId) setShownDraftId(draftSessionId);
  const sessionTarget: SessionModelCatalogTarget | undefined = draftSessionId
    ? undefined
    : { factoryProjectId: factoryId, sessionId, resourceId, threadId, enabled: resourceReady };
  const sessionModelsQuery = useSessionModelCatalogQuery(sessionTarget);
  const storedScope = project.data?.modelScope;
  const draftScope = storedScope === 'hybrid' ? kind : storedScope;
  const draftScopeLoading = Boolean(factoryId && !project.isSuccess);
  const catalogTarget: AvailableModelsTarget = sessionTarget
    ? { ...sessionTarget, startedFromDraft: sessionId === shownDraftId }
    : { ...newChatCatalogTarget(draftScope, factoryId), enabled: !draftScopeLoading };
  const modelsQuery = useAvailableModelsQuery(catalogTarget);
  const { data: models, error: modelsError } = modelsQuery;
  // While a session's own catalog loads, the chat goes on with the catalog it showed before, scope included.
  const keepsShownCatalog = modelsQuery.isPlaceholderData;
  const modelScope = sessionTarget
    ? (sessionModelsQuery.data?.modelScope ??
      (sessionModelsQuery.isSuccess || keepsShownCatalog ? draftScope : undefined))
    : draftScope;
  const scopeLoading = sessionTarget ? sessionModelsQuery.isPending && !keepsShownCatalog : draftScopeLoading;
  const { data: viewerModels } = useAvailableModelsQuery({
    scope: 'user',
    enabled: Boolean(readViewerModels) && modelScope === 'user',
  });
  const catalog = useMemo<ChatModelCatalog | undefined>(
    () =>
      scopeLoading
        ? undefined
        : {
            modelScope,
            projectModelScope: storedScope,
            models,
            modelsError: modelsError ?? undefined,
            viewerModels,
          },
    [scopeLoading, modelScope, storedScope, models, modelsError, viewerModels],
  );

  return { modelScope, catalogTarget, scopeLoading, sessionModelsQuery, catalog };
}
