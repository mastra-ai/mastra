import { Button } from '@mastra/playground-ui/components/Button';
import { GithubIcon } from '@mastra/playground-ui/icons/GithubIcon';
import { Input } from '@mastra/playground-ui/components/Input';
import { SearchInput } from '@mastra/playground-ui/components/SearchInput';
import { SegmentedControl, SegmentedControlItem } from '@mastra/playground-ui/components/SegmentedControl';
import { Txt } from '@mastra/playground-ui/components/Txt';
import { useDebouncedValue } from '@mastra/playground-ui/hooks/use-debounced-value';
import { IconArrowRotateClockwise } from '@mastra/playground-ui/icons/central/IconArrowRotateClockwise';
import { IconCrossMedium } from '@mastra/playground-ui/icons/central/IconCrossMedium';
import { useQueryClient } from '@tanstack/react-query';
import { useEffect, useId, useState } from 'react';

import { queryKeys } from '../../../../api/keys';
import { useGitLabProjectsQuery, useGitLabStatusQuery } from '../../../../hooks/useGitLabData';
import { useGithubSwitchQuery } from '../../../../hooks/useGithubApps';
import { useGithubReposQuery, useRefreshGithubReposMutation } from '../../../../hooks/useGithubRepos';
import { useGithubStatusQuery } from '../../../../hooks/useGithubStatus';
import { gitLabProjectRepository } from '../../factory/services/gitlab';
import { GITHUB_ADMIN_REQUIRED } from '../../settings/components/GithubAppsSwitch';
import { GithubPlatformManageLink } from '../../settings/components/GithubConnectionControls';
import type { GithubStatus, SourceControlRepository } from '../services/github';
import { githubCallbackAwaitsAccess } from '../services/githubCallbackRecovery';
import { defaultFactoryName } from '../services/onboardingFlow';
import { gitLabUnavailableReason, githubUnavailableReason, repositoryHost } from '../services/sourceControlHosts';
import type { SourceControlHost } from '../services/sourceControlHosts';
import type { GitHubAppCallbackResult } from './GitHubAppCallbackHandler';
import { OnboardingConnectionSkeleton } from './onboarding/OnboardingConnectionSkeleton';
import { OnboardingConnectionRow } from './onboarding/OnboardingConnectionRow';
import { OnboardingGithubAppsRows } from './onboarding/OnboardingGithubAppsRows';
import { OnboardingGithubHostRow } from './onboarding/OnboardingGithubHostRow';
import { OnboardingGithubNotice } from './onboarding/OnboardingGithubNotice';
import { OnboardingGitlabHostRow } from './onboarding/OnboardingGitlabHostRow';
import { OnboardingInset } from './onboarding/OnboardingInset';
import { OnboardingRepositoryError } from './onboarding/OnboardingRepositoryError';
import { OnboardingRepositoryRows } from './onboarding/OnboardingRepositoryRows';
import { OnboardingSearchInset } from './onboarding/OnboardingSearchInset';
import { OnboardingStepCard } from './onboarding/OnboardingStepCard';

export interface VcsFactoryStepProps {
  initialRepositories?: SourceControlRepository[];
  initialName?: string;
  githubRedirecting: boolean;
  githubCallback?: GitHubAppCallbackResult;
  onDismissGithubCallback: () => void;
  onConnect: () => void;
  /** Receives the current selection so it can be kept across the GitHub redirect. */
  onManageConnection: (repositories: SourceControlRepository[]) => void;
  /** The selected repositories, in pick order; never empty. */
  onContinue: (repositories: SourceControlRepository[]) => void;
  onNameChange?: (name: string | undefined) => void;
  onPreviewRepository?: (repository: SourceControlRepository | undefined) => void;
  /** The selection as it changes, before Continue, for the preview. */
  onSelectionChange?: (repositories: SourceControlRepository[]) => void;
}

export function VcsFactoryStep({
  initialRepositories,
  initialName,
  githubRedirecting,
  githubCallback,
  onDismissGithubCallback,
  onConnect,
  onManageConnection,
  onContinue,
  onNameChange,
  onPreviewRepository,
  onSelectionChange,
}: VcsFactoryStepProps) {
  // Decided once on arrival: a GitHub App result is about GitHub, so it opens there even over a GitLab
  // repository or a ready GitLab, and stays there when the result is dismissed. Undefined follows the
  // connection status, so an OAuth return lands on the connected host.
  const [pinnedHost, setPinnedHost] = useState<SourceControlHost | undefined>(() => {
    if (githubCallback) return 'github';
    const first = initialRepositories?.[0];
    return first && repositoryHost(first);
  });
  const [chosenRepositories, setChosenRepositories] = useState<SourceControlRepository[]>(initialRepositories ?? []);
  const [customName, setCustomName] = useState<string | undefined>(initialName);
  const factoryNameId = useId();
  const [query, setQuery] = useState('');
  const debouncedQuery = useDebouncedValue(query, 750);
  // Clearing the box shows the full list at once; only typing waits for the debounce.
  const search = query === '' ? '' : debouncedQuery;
  const queryClient = useQueryClient();
  const githubStatus = useGithubStatusQuery();
  // On a server that offers the GitHub app, an org that hasn't switched sets GitHub up on it and never sees the
  // legacy app: an admin installs the app, and the org switches to it (on its own with nothing on the legacy app
  // to move, otherwise once the admin confirms). Until then its legacy installations don't count as connected.
  // A server without the app connects GitHub as before.
  const offerApps = githubStatus.data?.mode === 'legacy';
  const connected = githubStatus.data?.connected === true && !offerApps;
  const githubSwitch = useGithubSwitchQuery(offerApps);
  const awaitingSwitch = offerApps && githubSwitch.isPending;
  const switchStatus = offerApps && githubSwitch.data?.mode === 'legacy' ? githubSwitch.data : undefined;
  // The org switched after GitHub status was cached: refetch it, so the page shows GitHub connected.
  const switchedSinceStatus = offerApps && githubSwitch.data?.mode === 'connect';
  useEffect(() => {
    if (switchedSinceStatus) void queryClient.invalidateQueries({ queryKey: queryKeys.githubStatus() });
  }, [switchedSinceStatus, queryClient]);
  // Status lists only usable legacy installations; the plan also counts suspended ones the switch still moves.
  const movingFromLegacy = switchStatus?.plan?.moving === true || (githubStatus.data?.installations.length ?? 0) > 0;
  const gitlabStatus = useGitLabStatusQuery();
  const gitlabConfigured = Boolean(gitlabStatus.data?.enabled && gitlabStatus.data.configured);
  const anyHostReady = connected || gitlabConfigured;
  const host = pinnedHost ?? (connected ? 'github' : 'gitlab');
  const hostReady = host === 'github' ? connected : gitlabConfigured;
  // One setup links repositories from one host; another host's can be added later in Settings.
  const selected = chosenRepositories.filter(repository => repositoryHost(repository) === host);
  const selectedIds = new Set(selected.map(repository => repository.id));
  const suggestedName = defaultFactoryName(selected);
  const repositorySearch = search || undefined;
  const repos = useGithubReposQuery(repositorySearch, connected && host === 'github');
  const refreshRepos = useRefreshGithubReposMutation(repositorySearch);
  const gitlabProjects = useGitLabProjectsQuery(gitlabConfigured && host === 'gitlab');
  const gitlabRepos = (gitlabProjects.data ?? []).flatMap(project => {
    const repository = gitLabProjectRepository(project);
    return repository ? [repository] : [];
  });
  const repositoryQuery = host === 'gitlab' ? gitlabProjects : repos;
  // A failed first load has no list; its empty-list text would wrongly blame repository access.
  const repositoriesFailed = repositoryQuery.isError && repositoryQuery.data === undefined;
  const refreshFailed = host === 'github' && refreshRepos.isError;
  const statusPending = githubStatus.isPending || gitlabStatus.isPending || awaitingSwitch;
  const settleCustomName = () => {
    if (customName === undefined) return;
    const trimmed = customName.trim();
    if (!trimmed) {
      setCustomName(undefined);
      onNameChange?.(undefined);
    } else {
      onNameChange?.(trimmed);
    }
  };
  const toggleRepository = (repository: SourceControlRepository) => {
    settleCustomName();
    const wasSelected = selectedIds.has(repository.id);
    const next = wasSelected ? selected.filter(candidate => candidate.id !== repository.id) : [...selected, repository];
    setChosenRepositories(next);
    onSelectionChange?.(next);
    onPreviewRepository?.(wasSelected ? next[0] : repository);
  };
  const resetChoice = () => {
    if (customName !== undefined && !customName.trim()) {
      setCustomName(undefined);
      onNameChange?.(undefined);
    }
    setChosenRepositories([]);
    onSelectionChange?.([]);
    onPreviewRepository?.(undefined);
    // A refresh failure was about the list it refreshed.
    refreshRepos.reset();
  };
  const continueWithSelection = () => {
    if (selected.length > 0) onContinue(selected);
  };
  const showRepositories = !statusPending && hostReady;
  // With no host ready both rows show; otherwise only the selected host's row, so it can be connected.
  const showGithubRow = !statusPending && !hostReady && (!anyHostReady || host === 'github');
  const showGitlabRow = !statusPending && !hostReady && (!anyHostReady || host === 'gitlab');
  const refreshGithub = () => {
    // The repository refresh re-syncs status itself; refetching here too cancels and repeats it.
    if (connected) {
      const listedIds = new Set(repos.data?.map(repository => repository.id));
      const listedAt = repos.dataUpdatedAt;
      const installationCount = githubStatus.data?.installations.length ?? 0;
      refreshRepos.mutate(undefined, {
        // A new installation or repository means the access an approval or a Platform fix waited on has landed.
        // The list is capped to the most recent repositories, so its length alone can't show that, and a
        // repository pushed since it loaded may only have moved into it.
        onSuccess: next => {
          if (!githubCallbackAwaitsAccess(githubCallback)) return;
          const status = queryClient.getQueryData<GithubStatus>(queryKeys.githubStatus());
          const newInstallation = (status?.installations.length ?? 0) > installationCount;
          const newRepository = next.some(
            repository =>
              !listedIds.has(repository.id) && !(repository.pushedAt && Date.parse(repository.pushedAt) > listedAt),
          );
          if (newInstallation || newRepository) onDismissGithubCallback();
        },
      });
      return;
    }
    // A fix made elsewhere (an approval, Platform's Refresh accounts) shows up here; its notice is then moot.
    void githubStatus.refetch().then(result => {
      if (result.data?.connected) onDismissGithubCallback();
    });
  };

  return (
    <OnboardingStepCard
      section="vcs"
      headerEnd={
        !statusPending &&
        anyHostReady && (
          <SegmentedControl
            aria-label="Source control host"
            value={host}
            onValueChange={next => {
              setPinnedHost(next);
              setQuery('');
              resetChoice();
            }}
            className="max-[899px]:w-full"
          >
            <SegmentedControlItem value="github" className="max-[899px]:min-w-0 max-[899px]:flex-1">
              GitHub
            </SegmentedControlItem>
            <SegmentedControlItem value="gitlab" className="max-[899px]:min-w-0 max-[899px]:flex-1">
              GitLab
            </SegmentedControlItem>
          </SegmentedControl>
        )
      }
      notice={
        // With no host ready both host rows show, so GitHub's notice belongs there too. Its notices are about
        // installing the legacy app, which an org that hasn't switched isn't offered.
        !offerApps &&
        (host === 'github' || !anyHostReady) && (
          <OnboardingGithubNotice
            callback={githubCallback}
            statusReason={githubStatus.data?.reason}
            statusChecked={githubStatus.isFetchedAfterMount}
            redirecting={githubRedirecting}
            refreshing={githubStatus.isFetching || refreshRepos.isPending}
            onConnect={onConnect}
            onRefresh={refreshGithub}
            onDismiss={onDismissGithubCallback}
          />
        )
      }
      actions={
        showRepositories &&
        host === 'github' && (
          <>
            {githubStatus.data?.mode === 'connect' ? (
              <GithubPlatformManageLink status={githubStatus.data} />
            ) : (
              <Button variant="ghost" size="sm" onClick={() => onManageConnection(selected)}>
                Manage access
              </Button>
            )}
            <Button
              variant="ghost"
              size="sm"
              aria-label="Refresh GitHub repositories"
              onClick={refreshGithub}
              icon={<IconArrowRotateClockwise />}
              loading={refreshRepos.isPending}
            >
              Refresh
            </Button>
          </>
        )
      }
      primary={
        showRepositories && (
          <Button variant="primary" disabled={selected.length === 0} onClick={continueWithSelection}>
            Continue
          </Button>
        )
      }
    >
      {statusPending && (
        <OnboardingInset>
          <OnboardingConnectionSkeleton label="Loading source control status" rows={2} />
        </OnboardingInset>
      )}
      {(showGithubRow || showGitlabRow) && (
        <OnboardingInset>
          {showGithubRow && switchStatus && (
            <OnboardingGithubAppsRows status={switchStatus} moving={movingFromLegacy} />
          )}
          {showGithubRow && offerApps && !switchStatus && (
            <OnboardingConnectionRow
              name="GitHub"
              icon={<GithubIcon />}
              description={githubSwitch.isError ? "Couldn't load GitHub." : GITHUB_ADMIN_REQUIRED}
              tone={githubSwitch.isError ? 'error' : 'muted'}
              action={
                githubSwitch.isError ? (
                  <Button variant="ghost" loading={githubSwitch.isFetching} onClick={() => void githubSwitch.refetch()}>
                    Retry
                  </Button>
                ) : undefined
              }
            />
          )}
          {showGithubRow && !offerApps && (
            <OnboardingGithubHostRow
              redirecting={githubRedirecting}
              unavailableReason={githubUnavailableReason(githubStatus.data?.reason)}
              retrying={githubStatus.isFetching}
              onConnect={onConnect}
              onRetry={() => void githubStatus.refetch()}
            />
          )}
          {showGitlabRow && (
            <OnboardingGitlabHostRow
              unavailableReason={gitLabUnavailableReason(gitlabStatus.data)}
              retrying={gitlabStatus.isFetching}
              onConnected={() => {
                setPinnedHost('gitlab');
                void gitlabStatus.refetch();
              }}
              onRetry={() => void gitlabStatus.refetch()}
            />
          )}
        </OnboardingInset>
      )}
      {showRepositories && (
        <OnboardingSearchInset
          search={
            <SearchInput
              label="Search repositories"
              placeholder="Find a repository"
              value={query}
              onValueChange={value => {
                setQuery(value);
                // A refresh failure was about the list it refreshed; the selection outlives the search.
                refreshRepos.reset();
              }}
            />
          }
        >
          {refreshFailed ? (
            <OnboardingRepositoryError
              message={refreshRepos.error.message}
              retrying={refreshRepos.isPending}
              onRetry={refreshGithub}
            />
          ) : (
            repositoryQuery.isError && (
              <OnboardingRepositoryError
                message={repositoryQuery.error.message}
                retrying={repositoryQuery.isFetching}
                onRetry={() => void repositoryQuery.refetch()}
              />
            )
          )}
          {!repositoriesFailed && (
            <div
              onMouseLeave={() => onPreviewRepository?.(selected[0])}
              onBlur={event => {
                if (!event.currentTarget.contains(event.relatedTarget)) onPreviewRepository?.(selected[0]);
              }}
            >
              <OnboardingRepositoryRows
                repositories={host === 'github' ? (repos.data ?? []) : gitlabRepos}
                host={host}
                search={search}
                pending={repositoryQuery.isPending}
                selectedRepositoryIds={selectedIds}
                onToggleRepository={toggleRepository}
                onPreviewRepository={onPreviewRepository}
              />
            </div>
          )}
        </OnboardingSearchInset>
      )}
      {showRepositories && (
        <OnboardingInset aria-label="Selected repositories" role="group" className="px-3 py-2">
          <Txt as="p" variant="caption" tone="muted" className="m-0">
            {selected.length === 0
              ? 'Pick one or more repositories. You can add more later in Settings.'
              : `${selected.length} ${selected.length === 1 ? 'repository' : 'repositories'} selected. You can add more later in Settings.`}
          </Txt>
          {selected.length > 0 && (
            <ul className="m-0 mt-1 flex list-none flex-col gap-0.5 p-0">
              {selected.map(repository => (
                <li key={repository.id} className="flex min-w-0 items-center justify-between gap-2">
                  <Txt as="span" variant="caption" className="min-w-0 truncate">
                    {repository.fullName}
                  </Txt>
                  <Button
                    variant="ghost"
                    size="icon-sm"
                    aria-label={`Remove ${repository.fullName}`}
                    onClick={() => toggleRepository(repository)}
                  >
                    <IconCrossMedium />
                  </Button>
                </li>
              ))}
            </ul>
          )}
        </OnboardingInset>
      )}
      {showRepositories && suggestedName !== undefined && (
        <OnboardingInset className="flex-row items-center justify-between gap-3 px-3 py-2">
          <Txt as="label" htmlFor={factoryNameId} variant="caption" tone="muted" className="shrink-0">
            Factory name
          </Txt>
          <Input
            id={factoryNameId}
            size="sm"
            maxLength={200}
            value={customName ?? suggestedName}
            placeholder={suggestedName}
            onChange={event => {
              const next = event.target.value;
              setCustomName(next);
              const trimmed = next.trim();
              onNameChange?.(trimmed || undefined);
            }}
            onKeyDown={event => {
              if (event.key === 'Enter') {
                event.preventDefault();
                continueWithSelection();
              }
            }}
            className="max-w-60 min-w-0 flex-1"
          />
        </OnboardingInset>
      )}
    </OnboardingStepCard>
  );
}
