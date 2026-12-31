import { useEffect } from 'react';
import { useRouteSessionId, useSessionHost } from '../context/SessionHostContext';
import type { SessionHostData } from '../context/SessionHostContext';

import { useChatSessionActions } from '../context/useChatSessionActions';
import { useDocumentTitle } from '../hooks/useDocumentTitle';
import { workItemReference } from '@/domains/factory';
import { useOpenSessionCard } from '@/domains/factory/card-panel/session-card-context';

function sessionRepository({ project, userSession }: SessionHostData) {
  return project?.repositories.find(candidate => candidate.projectRepositoryId === userSession?.projectRepositoryId);
}

/** Tab title for the open thread: the session card's reference (`PR #1567`, `ENG-123`), else the thread title. */
export function PageTitle() {
  const { factoryProjectId: factoryId, threadId, data, appTitle } = useSessionHost();
  const routeSessionId = useRouteSessionId();
  const { item } = useOpenSessionCard();
  const repository = sessionRepository(data);

  const { threads } = useChatSessionActions();

  const reference = item && workItemReference(item, repository?.slug);
  const threadTitle = threads?.list?.find(thread => thread.id === threadId)?.title?.trim();

  useEffect(() => {
    if (!routeSessionId || !threadTitle) return;
    void data.onSessionTitleChanged(factoryId, routeSessionId, threadTitle);
  }, [data, factoryId, routeSessionId, threadTitle]);

  useDocumentTitle(reference ?? threadTitle, appTitle);
  return null;
}
