import type { MastraDBMessage } from '@mastra/core/agent-controller';
import {
  mastraGatewayCreditsQueryOptions,
  sessionActivityQueryOptions,
  useFactory,
  useFactoryWeb,
  usePlanFileReader,
  useSessionVoice,
  useWorkspaceRefresh,
} from '@mastra/react/hooks/factory';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { forwardRef, useCallback, useMemo } from 'react';
import type { ReactNode } from 'react';
import { Link, useLocation, useMatch, useNavigate } from 'react-router';

import { useApiConfig } from '../../../../api/config';
import { INITIAL_THREAD_MESSAGE_LIMIT, queryKeys } from '../../../../api/keys';
import { useFactoryQuery } from '../../../../hooks/useFactories';
import { useFactoryAuth } from '../../../../hooks/useFactoryAuth';
import { toolSourceFromCatalog, useToolCatalogQuery } from '../../../../hooks/useToolCatalog';
import {
  addCachedSession,
  invalidateSessionQueries,
  sessionUnavailableError,
  updateCachedSessionTitle,
  useUserSessionQuery,
} from '../../../../hooks/useWorkspaces';
import {
  answerParkedApproval,
  createUserSession,
  takeUserSessionOwnership,
} from '../../workspaces/services/user-sessions';
import type { FactoryUserSession } from '@internal/factory-contract';

import { settingsSectionPath } from '../../settings/settingsSections';
import { relationshipPath } from '../../factory/services/relationshipPath';
import { cardPath, factoryHomePath, newUserSessionPath, threadPath } from '../../workspaces/services/factoryPaths';
import { FactorySubmitPlanCard } from '../components/FactorySubmitPlanCard';
import { AGENT_CONTROLLER_ID } from '../services/constants';
import { SessionHostContext } from '@mastra/playground-ui/domains/factory/session/thread/chat/context/SessionHostContext';
import { GatewayCreditsProvider } from '@mastra/playground-ui/domains/llm';
import type {
  SessionHost,
  SessionHostData,
  SessionLinkProps,
  SessionRouteKind,
  SessionSlots,
} from '@mastra/playground-ui/domains/factory/session/thread/chat/context/SessionHostContext';

export const FACTORY_SESSION_SLOTS: SessionSlots = {
  SubmitPlan: FactorySubmitPlanCard,
};

export interface FactorySessionRoute {
  factoryProjectId: string | undefined;
  routeKind: SessionRouteKind;
  /** The routed session: the workspace's, or a user thread's, whose thread id is its session id. */
  routedSessionId: string | undefined;
  threadId: string | undefined;
}

/** Factory's project, viewer and session records, read through its own query cache, and its writes to them. */
export function useFactorySessionData({ factoryProjectId, routeKind, routedSessionId, threadId }: FactorySessionRoute) {
  const { baseUrl } = useApiConfig();
  const queryClient = useQueryClient();
  const { data: project } = useFactoryQuery(factoryProjectId);
  const { data: viewer } = useFactoryAuth();
  const userSessionQuery = useUserSessionQuery(routedSessionId);
  const { data: activity } = useQuery({
    ...sessionActivityQueryOptions(useFactory(factoryProjectId)),
    enabled: Boolean(threadId),
  });
  const voice = useSessionVoice(routeKind === 'none' ? undefined : factoryProjectId);
  const workspacePath = sessionUnavailableError(userSessionQuery) ? undefined : routedSessionId;
  const readPlanFile = usePlanFileReader(workspacePath);
  const { onWorkspaceRunCompleted, onWorkspaceFilesChanged } = useWorkspaceRefresh();
  const catalogTools = useToolCatalogQuery().data?.tools;
  const toolSource = useMemo(() => toolSourceFromCatalog(catalogTools), [catalogTools]);

  const takeSessionOwnership = useCallback<NonNullable<SessionHostData['takeSessionOwnership']>>(
    async ({ sessionId, expectedOwnerId }) => {
      try {
        await takeUserSessionOwnership(baseUrl, sessionId, expectedOwnerId);
        // The server wrote the takeover into the session's threads.
        void queryClient.invalidateQueries({
          queryKey: queryKeys.agentControllerSessionThreadMessages(AGENT_CONTROLLER_ID, sessionId),
        });
      } finally {
        // A refusal means the owner moved under the viewer, and the model catalog follows the owner's credentials.
        void queryClient.invalidateQueries({ queryKey: queryKeys.userSession(sessionId) });
        void invalidateSessionQueries(queryClient, factoryProjectId);
        void queryClient.invalidateQueries({ queryKey: queryKeys.availableModels() });
      }
    },
    [baseUrl, queryClient, factoryProjectId],
  );

  const writes = useMemo(
    () =>
      ({
        createUserSession: ({ projectId, projectRepositoryId, ...options }, toError) => {
          const done = queryClient.query({
            queryKey: queryKeys.userSession(options.sessionId),
            queryFn: async (): Promise<FactoryUserSession> => {
              let session: FactoryUserSession;
              try {
                session = await createUserSession(baseUrl, projectRepositoryId, options);
              } catch (error) {
                throw toError(error);
              }
              addCachedSession(queryClient, projectId, session);
              return session;
            },
          });
          // A new session has no history, so the thread opens on an empty transcript
          // instead of waiting on a history read the session cannot answer yet.
          queryClient.setQueryData<MastraDBMessage[]>(
            queryKeys.agentControllerThreadMessages(
              AGENT_CONTROLLER_ID,
              options.sessionId,
              options.sessionId,
              INITIAL_THREAD_MESSAGE_LIMIT,
            ),
            [],
          );
          return done;
        },
        answerParkedApproval: (sessionId, decision, toolCallId) =>
          answerParkedApproval(baseUrl, sessionId, decision, toolCallId),
        onSessionTitleChanged: (projectId, sessionId, title) =>
          updateCachedSessionTitle(queryClient, projectId, sessionId, title),
        invalidateSessions: async projectId => {
          await Promise.all([
            queryClient.invalidateQueries({ queryKey: queryKeys.workItems(projectId) }),
            invalidateSessionQueries(queryClient, projectId),
          ]);
        },
      }) satisfies Pick<
        SessionHostData,
        'createUserSession' | 'answerParkedApproval' | 'onSessionTitleChanged' | 'invalidateSessions'
      >,
    [baseUrl, queryClient],
  );

  const userSession = userSessionQuery.data;
  const parkedSessionIds = activity?.parkedSessionIds;
  const data = useMemo<SessionHostData>(
    () => ({
      ...writes,
      project,
      viewer,
      userSession,
      parkedSessionIds,
      voice,
      takeSessionOwnership,
      readPlanFile,
      onWorkspaceRunCompleted,
      onWorkspaceFilesChanged,
    }),
    [
      writes,
      project,
      viewer,
      userSession,
      parkedSessionIds,
      voice,
      takeSessionOwnership,
      readPlanFile,
      onWorkspaceRunCompleted,
      onWorkspaceFilesChanged,
    ],
  );
  return { data, workspacePath, toolSource };
}

/** Fills the session host from Factory's router. Mounted once, above every session page. */
export function RouterSessionHost({ children }: { children: ReactNode }) {
  const location = useLocation();
  const navigate = useNavigate();
  // `useParams` in a layout can't see descendant params, so match the session routes explicitly.
  const factoryMatch = useMatch('/factories/:factoryId/*');
  const draftMatch = useMatch('/factories/:factoryId/new');
  const userDraftMatch = useMatch('/factories/:factoryId/user/new/:draftSessionId');
  const cardDraftMatch = useMatch('/factories/:factoryId/cards/:workItemId/new/:draftSessionId');
  const userThreadMatch = useMatch('/factories/:factoryId/user/threads/:threadId');
  const threadMatch = useMatch('/factories/:factoryId/workspaces/:sessionId/threads/:threadId');
  const sessionMatch = useMatch('/factories/:factoryId/workspaces/:sessionId');

  const factoryProjectId = factoryMatch?.params.factoryId;
  const routeKind: SessionRouteKind = threadMatch
    ? 'thread'
    : userThreadMatch
      ? 'user-thread'
      : userDraftMatch
        ? 'user-draft'
        : cardDraftMatch
          ? 'card-draft'
          : draftMatch
            ? 'draft'
            : 'none';
  const sessionId = (threadMatch ?? sessionMatch)?.params.sessionId;
  const threadId = threadMatch?.params.threadId ?? userThreadMatch?.params.threadId;
  const draftSessionId = (userDraftMatch ?? cardDraftMatch)?.params.draftSessionId;
  const workItemId = cardDraftMatch?.params.workItemId;

  const { data, workspacePath, toolSource } = useFactorySessionData({
    factoryProjectId,
    routeKind,
    routedSessionId: routeKind === 'user-thread' ? threadId : sessionId,
    threadId,
  });
  const host = useMemo<SessionHost>(() => {
    const factoryId = factoryProjectId ?? '';
    const from = { from: location };
    return {
      factoryProjectId,
      sessionId,
      workItemId,
      threadId,
      draftSessionId,
      routeKind,
      location: { pathname: location.pathname, search: location.search, state: location.state },
      LinkComponent: RouterSessionLink,
      navigate: (href, options) =>
        void navigate(href, {
          replace: options?.replace,
          state: options?.returnHere ? { ...(options.state as object | undefined), ...from } : options?.state,
        }),
      links: {
        settings: (section, anchor) => settingsSectionPath(factoryId, section, anchor),
        thread: thread => threadPath(factoryId, thread),
        userThread: id => `/factories/${factoryId}/user/threads/${id}`,
        newUserSession: () => newUserSessionPath(factoryId),
        channelThread: id => `/factories/${factoryId}/threads/${id}`,
        knowledgePage: pageId =>
          `/factories/${encodeURIComponent(factoryId)}/knowledge?page=${encodeURIComponent(pageId)}&view=page`,
        project: id => factoryHomePath({ id }),
        card: workItemId => cardPath(factoryId, workItemId, undefined),
        workItemBoard: item => relationshipPath(item, factoryId),
      },
      data,
      workspacePath,
      toolSource,
      slots: FACTORY_SESSION_SLOTS,
    };
  }, [
    factoryProjectId,
    sessionId,
    threadId,
    draftSessionId,
    workItemId,
    routeKind,
    location,
    navigate,
    data,
    workspacePath,
    toolSource,
  ]);

  // Run errors the gateway's credits caused offer to add them. The app layout's loader already sent this read, and a
  // server without a Mastra account refuses it: a refusal is not sent again on mount.
  const credits = useQuery({
    ...mastraGatewayCreditsQueryOptions(useFactoryWeb(), factoryProjectId),
    retryOnMount: false,
  }).data;
  return (
    <SessionHostContext.Provider value={host}>
      <GatewayCreditsProvider credits={credits}>{children}</GatewayCreditsProvider>
    </SessionHostContext.Provider>
  );
}

const RouterSessionLink = forwardRef<HTMLAnchorElement, SessionLinkProps>(function RouterSessionLink(
  { href, returnHere, ...props },
  ref,
) {
  const location = useLocation();
  return <Link ref={ref} to={href ?? ''} state={returnHere ? { from: location } : undefined} {...props} />;
});
