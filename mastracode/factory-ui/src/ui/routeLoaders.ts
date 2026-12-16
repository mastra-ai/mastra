import { DEFAULT_BOARD_ID, PULL_REQUEST_SOURCE_FILTER } from '@internal/factory-contract';
import { noop } from '@tanstack/react-query';
import type { QueryClient } from '@tanstack/react-query';
import { replace } from 'react-router';
import type { LoaderFunctionArgs, ShouldRevalidateFunction } from 'react-router';

import type { ApiConfig } from '../api/config';
import { queryKeys } from '../api/keys';
import { defaultModelQueryOptions } from '../hooks/use-default-model';
import { mastraGatewayCreditsQueryOptions, providersQueryOptions } from '../hooks/use-providers';
import { availableModelsQueryOptions } from '../hooks/useAvailableModels';
import { factoriesQueryOptions } from '../hooks/useFactories';
import {
  boardCatalogQueryOptions,
  factoryDecisionHistoryQueryOptions,
  intakeRoutesQueryOptions,
  prefetchBoardContent,
  prefetchBoardRouting,
  prefetchBoardSettings,
  prefetchCardSessionPanel,
  prefetchProviderSettings,
  sessionActivityQueryOptions,
  workItemActivityQueryOptions,
  workItemSessionRepositoryQueryOptions,
  workItemStartersQueryOptions,
  pullRequestSubscriptionsQueryOptions,
  voiceSettingsQueryOptions,
} from '@mastra/react/hooks/factory';
import { awaitDraftSessionStart } from '@mastra/playground-ui/domains/factory/session/thread/chat/services/draftSessionStarts';
import { factoryProjectQueryOptions } from '../hooks/useFactoryDefaultModel';
import { gitLabStatusQueryOptions } from '../hooks/useGitLabData';
import { githubStatusQueryOptions } from '../hooks/useGithubStatus';
import { incidentioStatusQueryOptions } from '../hooks/useIncidentioData';
import { intakeBindingsQueryOptions, intakeConfigQueryOptions } from '../hooks/useIntakeConfig';
import { jiraStatusQueryOptions } from '../hooks/useJiraData';
import { linearStatusQueryOptions } from '../hooks/useLinearData';
import { activePlatformConnectionQueryOptions } from '../hooks/usePlatformConnections';
import { serverFeaturesQueryOptions } from '../hooks/useServerFeatures';
import { serverStatusQueryOptions } from '../hooks/useServerStatus';
import { sessionRowsQueryOptions } from '../hooks/useSessionRows';
import { threadMessagesQueryOptions } from '../hooks/useAgentControllerThreadMessages';
import { userSessionQueryOptions } from '../hooks/useWorkspaces';
import { AGENT_CONTROLLER_ID } from './domains/chat/services/constants';
import {
  activityDepth,
  boardCanvasPhasesRequest,
  boardPhasesRequestFromSearch,
  DEFAULT_ACTIVITY_PERIOD,
  readCanvasFocus,
} from '@mastra/playground-ui/domains/factory';
import { parseBoardConfigPath } from './domains/boardConfig/boardConfigPaths';
import { linkedSessionRepository } from './domains/factory/hooks/useSessionRepository';
import { ruleDecisionGroup } from './domains/factory/ruleDecisionGroups';
import { isSettingsPath } from './domains/settings/hooks/useSettingsOpen';
import { readPinnedSessions } from './domains/workspaces/hooks/usePinnedSessions';
import { readSessionFilters } from './domains/workspaces/hooks/useSessionFilters';
import { readSessionListView } from './domains/workspaces/hooks/useSessionListView';
import { hasLinkedRepository } from './domains/workspaces/services/factoryRepositories';
import { sessionRowsRequest } from './domains/workspaces/services/sessionRowReads';
import type { FactoryProject } from './domains/workspaces/services/github';
import type { LazyPageComponent } from './layouts/PageSuspense';

export interface RouteLoaderServices {
  queryClient: QueryClient;
  api: ApiConfig;
}

/** Starts a page's reads. A prefetch may return the reads a held navigation waits for. */
export type Prefetch = (services: RouteLoaderServices, args: LoaderFunctionArgs) => void | Promise<unknown>;

/** A prerequisite for entering a route, even when its reads can finish in the background. */
export type EntryWait = (services: RouteLoaderServices, args: LoaderFunctionArgs) => Promise<unknown> | undefined;

/**
 * Route loaders start a page's code and reads as the navigation begins, and a click never waits
 * for them: the page opens at once and shows its own loading states while the reads it shares
 * with the loader answer. Only a navigation that keeps the page on screen (`holdsNavigation`),
 * such as a draft continuing into its thread, waits for the reads its prefetch returns. A page
 * that can't open before some work ends names it as `waitFor`, which runs before its prefetch.
 */
export function createLoadOnEntry(services: RouteLoaderServices | undefined, holdsNavigation?: () => boolean) {
  return function loadOnEntry(
    prefetch?: Prefetch,
    page?: Pick<LazyPageComponent, 'preload'>,
    shouldRevalidate: ShouldRevalidateFunction = () => false,
    waitFor?: EntryWait,
  ) {
    if (!services) return {};
    const enter = (args: LoaderFunctionArgs) => {
      const reads = prefetch?.(services, args);
      return holdsNavigation?.() ? reads : undefined;
    };
    return {
      loader: (args: LoaderFunctionArgs) => {
        page?.preload().catch(noop);
        const waiting = waitFor?.(services, args);
        if (!waiting) return enter(args);
        return waiting.then(() => {
          if (!args.request.signal.aborted) return enter(args);
        });
      },
      shouldRevalidate,
    };
  };
}

// No `/auth/me` here: `AuthGuard` refetches it on every mount, so prefetching it would send it twice.
export const prefetchFactories: Prefetch = ({ queryClient, api }) => {
  void queryClient.query(factoriesQueryOptions(api.baseUrl)).catch(noop);
};

function whenFactoryListed(
  { queryClient, api }: RouteLoaderServices,
  factoryId: string,
  start: (factory: FactoryProject) => void,
) {
  queryClient.query({ ...factoriesQueryOptions(api.baseUrl), staleTime: 'static' }).then(factories => {
    const factory = factories.find(candidate => candidate.id === factoryId);
    if (factory) start(factory);
  }, noop);
}

export const prefetchFactoryLayout: Prefetch = (services, { params }) => {
  const { factoryId } = params;
  if (!factoryId) return;
  const { queryClient, api } = services;
  whenFactoryListed(services, factoryId, factory => {
    if (!hasLinkedRepository(factory)) return;
    void queryClient.query(sessionActivityQueryOptions(api.mastra.getFactory(factoryId))).catch(noop);
  });
};

export const prefetchAppLayout: Prefetch = (services, { params, request }) => {
  const { factoryId } = params;
  if (!factoryId) return;
  const { queryClient, api } = services;
  void queryClient.query(serverStatusQueryOptions(api.client)).catch(noop);
  // The session host reads the gateway's credits under every page, Settings included: the model picker and run errors
  // say when they ran out and offer to add them.
  void queryClient.query(mastraGatewayCreditsQueryOptions(api.mastra.getFactoryWeb(), factoryId)).catch(noop);
  const { pathname } = new URL(request.url);
  if (isSettingsPath(pathname)) return;
  void queryClient.query(serverFeaturesQueryOptions(api.client)).catch(noop);
  void queryClient.query(boardCatalogQueryOptions(api.mastra.getFactory(factoryId))).catch(noop);
  // Says whether the sidebar offers "New board": only organization admins may change boards.
  void queryClient.query(intakeRoutesQueryOptions(api.mastra.getFactory(factoryId))).catch(noop);
  const { sort, groupBy, revealChildSessions } = readSessionListView();
  const rows = sessionRowsRequest({
    sort,
    groupBy,
    filters: readSessionFilters(),
    pinned: readPinnedSessions(),
    // User sessions route as `user/threads/:threadId`.
    open: params.sessionId ?? params.threadId,
    children: revealChildSessions,
    windows: {},
  });
  void queryClient.query(sessionRowsQueryOptions(api.baseUrl, factoryId, rows)).catch(noop);
};

export const prefetchBoard: Prefetch = (services, { params, request }) => {
  const { factoryId } = params;
  if (!factoryId) return;
  const { queryClient, api } = services;
  // The board's reads leave with the Factory list, not once it answers: waiting to hear a
  // repository is linked would start every board a round trip later.
  const board = params.boardId ?? DEFAULT_BOARD_ID;
  prefetchBoardContent(queryClient, api.mastra.getFactory(factoryId), {
    board,
    view: boardPhasesRequestFromSearch(board, new URL(request.url).searchParams),
  });
  whenFactoryListed(services, factoryId, factory => {
    if (!hasLinkedRepository(factory)) return;
    void queryClient.query(intakeConfigQueryOptions(api.baseUrl)).catch(noop);
    void queryClient.query(intakeBindingsQueryOptions(api.baseUrl)).catch(noop);
    void queryClient.query(githubStatusQueryOptions(api.baseUrl)).catch(noop);
    void queryClient.query(gitLabStatusQueryOptions(api.baseUrl)).catch(noop);
    void queryClient.query(linearStatusQueryOptions(api.baseUrl)).catch(noop);
    void queryClient.query(jiraStatusQueryOptions(api.baseUrl)).catch(noop);
    void queryClient.query(incidentioStatusQueryOptions(api.baseUrl)).catch(noop);
    // The source filter offers Vanta while a Vanta connection is active.
    void queryClient.query(activePlatformConnectionQueryOptions(api.baseUrl, 'vanta')).catch(noop);
  });
};

/** The item an open test names, from the page's URL: the canvas lights it up and a rule opened from it retests it. */
function openTest(url: URL): string | undefined {
  const focus = readCanvasFocus(url.searchParams);
  return focus && 'test' in focus ? focus.test : undefined;
}

/** A board's settings: the board, the rules around it, its cards per phase, the skills and the open test's item. */
export const prefetchBoardConfig: Prefetch = ({ queryClient, api }, { params, request }) => {
  const { factoryId } = params;
  if (!factoryId) return;
  const url = new URL(request.url);
  const board = parseBoardConfigPath(url.pathname)?.boardId ?? DEFAULT_BOARD_ID;
  prefetchBoardSettings(queryClient, api.mastra.getFactory(factoryId), {
    board,
    phases: boardCanvasPhasesRequest(board),
    test: openTest(url),
  });
  // The rules' source conditions offer the trackers bound to the project.
  void queryClient.query(intakeBindingsQueryOptions(api.baseUrl)).catch(noop);
};

/** A board's routing: the intake order, the rules, what they would move, Not routed and the open test's item. */
export const prefetchBoardIntake: Prefetch = ({ queryClient, api }, { params, request }) => {
  const { factoryId } = params;
  if (!factoryId) return;
  prefetchBoardRouting(queryClient, api.mastra.getFactory(factoryId), { test: openTest(new URL(request.url)) });
  // The sources column lists the trackers bound to the project.
  void queryClient.query(intakeBindingsQueryOptions(api.baseUrl)).catch(noop);
};

/** Where a link to the retired Review board lands on Work: the link's query, with pull requests alone. */
export function retiredReviewBoardSearch(search: string): URLSearchParams {
  const params = new URLSearchParams(search);
  // Picked sources widen the filter, so any other source would show cards the Review board never held.
  params.set('source', PULL_REQUEST_SOURCE_FILTER);
  return params;
}

/** A retired Review board link opens Work once the catalog says the board is gone: what Work reads starts now. */
export const prefetchRetiredReviewBoard: Prefetch = (services, args) => {
  const url = new URL(args.request.url);
  url.search = retiredReviewBoardSearch(url.search).toString();
  prefetchBoard(services, { ...args, request: new Request(url, { signal: args.request.signal }) });
};

export const prefetchComposer: Prefetch = ({ queryClient, api }, { params }) => {
  const { factoryId } = params;
  if (!factoryId) return;
  void queryClient.query(factoryProjectQueryOptions(api.baseUrl, factoryId)).catch(noop);
  void queryClient.query(defaultModelQueryOptions(api.mastra.getFactoryWeb())).catch(noop);
  void queryClient.query(providersQueryOptions(api.mastra.getFactoryWeb())).catch(noop);
  void queryClient
    .query({ ...voiceSettingsQueryOptions(api.mastra.getFactoryWeb(), factoryId), ...CACHED_UNLESS_INVALIDATED })
    .catch(noop);
};

/**
 * A draft offers starters counted off the board, and the board's activity, around the composer. A draft
 * whose session started after it was left opens that session's thread instead, which sends its first
 * prompt, so returning to it can't start the same session twice.
 */
export const prefetchDraft: Prefetch = (services, args) => {
  const { factoryId, draftSessionId } = args.params;
  const { queryClient, api } = services;
  if (factoryId && draftSessionId && queryClient.getQueryData(queryKeys.userSession(draftSessionId))) {
    throw replace(`/factories/${factoryId}/user/threads/${draftSessionId}`);
  }
  prefetchComposer(services, args);
  if (!factoryId) return;
  void queryClient.query(workItemStartersQueryOptions(api.mastra.getFactory(factoryId))).catch(noop);
  void queryClient
    .query(workItemActivityQueryOptions(api.mastra.getFactory(factoryId), activityDepth(DEFAULT_ACTIVITY_PERIOD)))
    .catch(noop);
};

/** Each draft is its own: returning to one may find its session started, which sends it on to the thread. */
export const reloadOnAnotherDraft: ShouldRevalidateFunction = ({ currentParams, nextParams }) =>
  currentParams.draftSessionId !== nextParams.draftSessionId;

/** Wait for the first send before deciding whether Back should show the draft or its thread. */
export const awaitDraftStart: EntryWait = ({ queryClient }, { params, request }) =>
  params.draftSessionId ? awaitDraftSessionStart(queryClient, params.draftSessionId, request.signal) : undefined;

/**
 * A card's draft offers the card's own actions under the composer, and its panel names the
 * repository the session would start in, read once the card answers.
 */
export const prefetchCardDraft: Prefetch = (services, args) => {
  prefetchComposer(services, args);
  const { factoryId, workItemId } = args.params;
  if (!factoryId || !workItemId) return;
  const { queryClient, api } = services;
  const factory = api.mastra.getFactory(factoryId);
  void prefetchCardSessionPanel(queryClient, factory, { workItemId })
    .then(item => (item ? queryClient.query(workItemSessionRepositoryQueryOptions(factory, item)) : undefined))
    .catch(noop);
};

// The loader fills in what is missing; the page's own queries refresh what is cached.
const CACHED_UNLESS_INVALIDATED = { staleTime: Infinity };

/**
 * The Models settings: the Factory's routing and packs, your packs, the models each card's packs pick from, and the
 * providers both cards list. All start at once, so no card waits on another read.
 */
function prefetchModelSettings({ queryClient, api }: RouteLoaderServices, factoryId: string) {
  const web = api.mastra.getFactoryWeb();
  for (const scope of ['user', 'org'] as const) {
    void queryClient
      .query({ ...availableModelsQueryOptions(web, { scope }), ...CACHED_UNLESS_INVALIDATED })
      .catch(noop);
  }
  void queryClient
    .query({ ...factoryProjectQueryOptions(api.baseUrl, factoryId), ...CACHED_UNLESS_INVALIDATED })
    .catch(noop);
  void queryClient.query({ ...defaultModelQueryOptions(web), ...CACHED_UNLESS_INVALIDATED }).catch(noop);
  void prefetchProviderSettings(queryClient, web);
}

/** A settings section starts the reads it shows. */
export const prefetchSettingsSection: Prefetch = (services, { params }) => {
  const { factoryId, section } = params;
  if (factoryId && section === 'models') prefetchModelSettings(services, factoryId);
};

/**
 * A session's frame (its card, board and PR subscriptions) and its first message window, all
 * read at once. A click opens the page before they answer, and the header, panel and transcript
 * fill in from their own loading states. A draft continuing into its thread waits for the frame
 * (the returned reads), not the transcript, which it already shows.
 */
export const prefetchSessionFrame: Prefetch = (services, { params, request }) => {
  const { queryClient, api } = services;
  const { factoryId, threadId } = params;
  const sessionId = params.sessionId ?? threadId;
  if (!factoryId || !sessionId || !threadId) return;
  prefetchThreadHistory(services, request, params.sessionId, sessionId, threadId);
  // Every session page reads the project's model settings (`factoryProject`, for the model scope)
  // and the composer's voice settings.
  void queryClient
    .query({ ...factoryProjectQueryOptions(api.baseUrl, factoryId), ...CACHED_UNLESS_INVALIDATED })
    .catch(noop);
  void queryClient
    .query({ ...voiceSettingsQueryOptions(api.mastra.getFactoryWeb(), factoryId), ...CACHED_UNLESS_INVALIDATED })
    .catch(noop);
  return Promise.all([
    params.sessionId
      ? prefetchCardSessionPanel(
          queryClient,
          api.mastra.getFactory(factoryId),
          { sessionId: params.sessionId },
          CACHED_UNLESS_INVALIDATED,
        )
      : undefined,
    prefetchSessionSubscriptions(services, factoryId, sessionId, threadId).catch(noop),
  ]);
};

/**
 * The thread's first message window, read beside the session's own metadata
 * rather than after it: the server resolves the session's memory resource from
 * its id, so the transcript can show before the session's details answer. A
 * window already cached is kept (a draft seeds its new thread's), and the page
 * re-reads it on mount for whatever the live stream missed.
 */
function prefetchThreadHistory(
  { queryClient, api }: RouteLoaderServices,
  request: Request,
  routeSessionId: string | undefined,
  sessionId: string,
  threadId: string,
) {
  // Mirrors the chat's address: a workspace link may name another session to bind to.
  const search = new URL(request.url).searchParams;
  const address = routeSessionId ? (search.get('sessionId') ?? search.get('resourceId') ?? sessionId) : sessionId;
  void queryClient
    .query({
      ...threadMessagesQueryOptions({
        agentControllerId: AGENT_CONTROLLER_ID,
        sessionId: address,
        threadId,
        baseUrl: api.baseUrl,
        isSessionThread: threadId === sessionId,
      }),
      ...CACHED_UNLESS_INVALIDATED,
    })
    .catch(noop);
}

async function prefetchSessionSubscriptions(
  { queryClient, api }: RouteLoaderServices,
  factoryId: string,
  sessionId: string,
  threadId: string,
) {
  const [factories, session] = await Promise.all([
    queryClient.query({ ...factoriesQueryOptions(api.baseUrl), ...CACHED_UNLESS_INVALIDATED }).catch(() => undefined),
    queryClient
      .query({ ...userSessionQueryOptions(api.baseUrl, sessionId), ...CACHED_UNLESS_INVALIDATED })
      .catch(() => undefined),
  ]);
  const factory = factories?.find(candidate => candidate.id === factoryId);
  const { repository, provider } = linkedSessionRepository(factory, session);
  if (!repository) return;
  await queryClient
    .query({
      ...pullRequestSubscriptionsQueryOptions(api.mastra.getFactoryWeb(), sessionId, threadId, provider),
      ...CACHED_UNLESS_INVALIDATED,
    })
    .catch(noop);
}

export const reloadOnAnotherThread: ShouldRevalidateFunction = ({ currentParams, nextParams }) =>
  currentParams.sessionId !== nextParams.sessionId || currentParams.threadId !== nextParams.threadId;

export const prefetchRuleDecisions: Prefetch = ({ queryClient, api }, { params, request }) => {
  const { factoryId } = params;
  if (!factoryId) return;
  const group = ruleDecisionGroup(new URL(request.url).searchParams.get('group'));
  void queryClient
    .infiniteQuery(factoryDecisionHistoryQueryOptions(api.mastra.getFactory(factoryId), group.key, group.statuses))
    .catch(noop);
};
