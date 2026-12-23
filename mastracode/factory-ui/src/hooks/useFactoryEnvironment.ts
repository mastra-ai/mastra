import { isEnvironmentBuildActive } from '@mastra/playground-ui/components/EnvironmentBuild';
import type { EnvironmentBuild } from '@mastra/playground-ui/components/EnvironmentBuild';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useCallback, useEffect, useRef, useState } from 'react';

import { useApiConfig } from '../api/config';
import { queryKeys } from '../api/keys';
import {
  getEnvironmentBuild,
  getFactoryEnvironment,
  listEnvironmentBuilds,
  patchFactoryEnvironment,
  requestEnvironmentBuild,
} from '../ui/domains/workspaces/services/environment';
import type { FactoryEnvironmentPatch, FactoryEnvironmentPayload } from '../ui/domains/workspaces/services/environment';

/**
 * A Factory's environment (resources, ordered repositories and setup) through
 * the shared React Query cache. Idle without a factory id.
 */
export function useFactoryEnvironmentQuery(factoryId: string | undefined) {
  const { baseUrl } = useApiConfig();
  return useQuery({
    queryKey: queryKeys.factoryEnvironment(factoryId),
    queryFn: () => getFactoryEnvironment(baseUrl, factoryId!),
    enabled: Boolean(factoryId),
  });
}

/** How often, and how many times, the page looks for the build a save started. */
const SAVED_BUILD_POLL_MS = 2_000;
const SAVED_BUILD_MAX_READS = 20;

/**
 * Persist environment changes. The response carries the whole environment, so
 * the cache is replaced from it and then refetched: the PATCH is not
 * transactional, so a half-applied save shows up as what the server really
 * holds. The factory query is invalidated because its repository list mirrors
 * part of the environment.
 */
export function useSaveFactoryEnvironmentMutation() {
  const { baseUrl } = useApiConfig();
  const queryClient = useQueryClient();
  // The server starts the build a save asks for after it answered, so the page reads the environment again until
  // a new build shows up, or gives up quietly when the save changed nothing a build depends on.
  const followSavedBuild = async (factoryId: string, before: string | undefined) => {
    for (let read = 0; read < SAVED_BUILD_MAX_READS; read += 1) {
      await new Promise(resolve => setTimeout(resolve, SAVED_BUILD_POLL_MS));
      const environment = await queryClient
        .fetchQuery({
          queryKey: queryKeys.factoryEnvironment(factoryId),
          queryFn: () => getFactoryEnvironment(baseUrl, factoryId),
          staleTime: 0,
        })
        .catch(() => undefined);
      if (environment?.build?.buildId && environment.build.buildId !== before) {
        void queryClient.invalidateQueries({ queryKey: queryKeys.factoryEnvironmentBuilds(factoryId) });
        return;
      }
    }
  };
  return useMutation({
    mutationFn: ({ factoryId, input }: { factoryId: string; input: FactoryEnvironmentPatch }) =>
      patchFactoryEnvironment(baseUrl, factoryId, input),
    onSuccess: (saved, { factoryId }) => {
      const before = saved.environment.build?.buildId;
      queryClient.setQueryData(queryKeys.factoryEnvironment(factoryId), saved.environment);
      void queryClient.invalidateQueries({ queryKey: queryKeys.factoryEnvironment(factoryId) });
      void queryClient.invalidateQueries({ queryKey: queryKeys.factoryProject(factoryId) });
      void followSavedBuild(factoryId, before);
    },
  });
}

/** Build the environment template now; the environment and the history refetch so the new build id shows. */
export function useRequestEnvironmentBuildMutation() {
  const { baseUrl } = useApiConfig();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({ factoryId }: { factoryId: string }) => requestEnvironmentBuild(baseUrl, factoryId),
    onSuccess: (_started, { factoryId }) => {
      void queryClient.invalidateQueries({ queryKey: queryKeys.factoryEnvironment(factoryId) });
      void queryClient.invalidateQueries({ queryKey: queryKeys.factoryEnvironmentBuilds(factoryId) });
    },
  });
}

const ACTIVE_BUILD_POLL_MS = 10_000;
/** The workflow pins the template on its own 15 s poll after the provider reports ready. */
const PIN_WAIT_POLL_MS = 5_000;
const PIN_WAIT_MAX_POLLS = 12;

/**
 * Live status of one build, polled every 10 s only while it is pending or
 * building. The environment query itself never polls; when the build settles
 * the environment refetches, and keeps refetching every 5 s (for up to a
 * minute) while a ready build's template is not yet the pinned one, because
 * the workflow writes the pin on its own poll after the provider says ready.
 */
export function useEnvironmentBuildQuery(factoryId: string | undefined, buildId: string | undefined) {
  const { baseUrl } = useApiConfig();
  const queryClient = useQueryClient();
  const pinPolls = useRef(0);
  const awaitingPin = (build: EnvironmentBuild | undefined) => {
    if (build?.status !== 'ready' || !build.templateId) return false;
    const environment = queryClient.getQueryData<FactoryEnvironmentPayload>(queryKeys.factoryEnvironment(factoryId));
    return environment !== undefined && environment.activeTemplateId !== build.templateId;
  };
  return useQuery({
    queryKey: queryKeys.factoryEnvironmentBuild(factoryId, buildId),
    queryFn: async () => {
      const previous = queryClient.getQueryData<EnvironmentBuild>(
        queryKeys.factoryEnvironmentBuild(factoryId, buildId),
      );
      const build = await getEnvironmentBuild(baseUrl, factoryId!, buildId!);
      if (isEnvironmentBuildActive(previous) && !isEnvironmentBuildActive(build)) {
        pinPolls.current = 0;
        void queryClient.invalidateQueries({ queryKey: queryKeys.factoryEnvironment(factoryId) });
        void queryClient.invalidateQueries({ queryKey: queryKeys.factoryEnvironmentBuilds(factoryId) });
      } else if (awaitingPin(build)) {
        pinPolls.current += 1;
        void queryClient.invalidateQueries({ queryKey: queryKeys.factoryEnvironment(factoryId) });
      }
      return build;
    },
    enabled: Boolean(factoryId && buildId),
    refetchInterval: query => {
      if (isEnvironmentBuildActive(query.state.data)) return ACTIVE_BUILD_POLL_MS;
      if (awaitingPin(query.state.data) && pinPolls.current < PIN_WAIT_MAX_POLLS) return PIN_WAIT_POLL_MS;
      return false;
    },
  });
}

/** The provider's build history, newest first; only asked for when the provider keeps one. */
export function useEnvironmentBuildsQuery(factoryId: string | undefined, enabled: boolean) {
  const { baseUrl } = useApiConfig();
  return useQuery({
    queryKey: queryKeys.factoryEnvironmentBuilds(factoryId),
    queryFn: () => listEnvironmentBuilds(baseUrl, factoryId!),
    enabled: Boolean(factoryId) && enabled,
  });
}

/** How often a running build's log is read for new lines. */
const LIVE_LOG_POLL_MS = 2_000;

/**
 * One build's log, read a page at a time from where the last read ended.
 * While the build runs, new lines are read every 2 s; once it finishes,
 * `loadMore` reads the next page until a read returns none. `latest` is the
 * newest read of the build, for its status and failure reason.
 */
export function useEnvironmentBuildLog(factoryId: string, build: EnvironmentBuild) {
  const { baseUrl } = useApiConfig();
  const [log, setLog] = useState<{ lines?: string[]; latest?: EnvironmentBuild; caughtUp: boolean; error?: string }>({
    caughtUp: false,
  });
  const offset = useRef(0);
  const reading = useRef(false);
  const live = isEnvironmentBuildActive(log.latest ?? build);

  const loadMore = useCallback(async () => {
    if (reading.current) return;
    reading.current = true;
    try {
      const read = await getEnvironmentBuild(baseUrl, factoryId, build.buildId, { logsOffset: offset.current });
      const page = read.logs ?? [];
      offset.current += page.length;
      // An empty page keeps the same lines, so polling a quiet build doesn't re-render the log.
      setLog(previous => ({
        lines: page.length > 0 ? [...(previous.lines ?? []), ...page] : (previous.lines ?? []),
        latest: read,
        caughtUp: page.length === 0,
      }));
    } catch (err) {
      setLog(previous => ({ ...previous, error: err instanceof Error ? err.message : 'Failed to load the build log' }));
      return { isError: true };
    } finally {
      reading.current = false;
    }
  }, [baseUrl, factoryId, build.buildId]);

  useEffect(() => {
    void loadMore();
  }, [loadMore]);

  useEffect(() => {
    if (!live) return;
    const timer = setInterval(() => void loadMore(), LIVE_LOG_POLL_MS);
    return () => clearInterval(timer);
  }, [live, loadMore]);

  return { ...log, live, loadMore };
}
