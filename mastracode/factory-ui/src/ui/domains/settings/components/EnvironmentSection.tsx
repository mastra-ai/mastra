import { Notice } from '@mastra/playground-ui/components/Notice';
import { Skeleton, SkeletonText } from '@mastra/playground-ui/components/Skeleton';
import { toast } from '@mastra/playground-ui/components/Toaster';
import { SettingsContainer, SettingsRow, SettingsSkeleton } from '@mastra/playground-ui/new/settings';
import { useEffect, useRef } from 'react';
import { useSearchParams } from 'react-router';

import {
  useEnvironmentBuildLog,
  useEnvironmentBuildQuery,
  useEnvironmentBuildsQuery,
  useFactoryEnvironmentQuery,
  useRequestEnvironmentBuildMutation,
} from '../../../../hooks/useFactoryEnvironment';
import type { FactoryEnvironmentPayload } from '../../workspaces/services/environment';
import {
  EnvironmentBuildHistory,
  EnvironmentBuildLog,
  EnvironmentBuildStatus,
} from '@mastra/playground-ui/components/EnvironmentBuild';
import type { EnvironmentBuild } from '@mastra/playground-ui/components/EnvironmentBuild';
import { BuildTriggersRows } from './environment/BuildTriggersBlock';
import { providerLine, SandboxBlock } from './environment/SandboxBlock';
import { AddSandboxEnvButton, SandboxEnvsBlock } from './environment/SandboxEnvsBlock';
import { WorkspaceSetupBlock } from './environment/WorkspaceSetupBlock';
import { useEnvironmentSave } from './environment/useEnvironmentSave';
import { SettingsSubsection } from './SettingsSubsection';

export function EnvironmentSection({ factoryId }: { factoryId: string }) {
  const environmentQuery = useFactoryEnvironmentQuery(factoryId);

  if (environmentQuery.isError) {
    return (
      <Notice variant="destructive">
        {environmentQuery.error instanceof Error ? environmentQuery.error.message : 'Failed to load environment'}
      </Notice>
    );
  }
  if (!environmentQuery.data) return <EnvironmentSkeleton label="Loading environment" />;

  return <EnvironmentBlocks key={factoryId} factoryId={factoryId} environment={environmentQuery.data} />;
}

export function EnvironmentSkeleton({ label }: { label: string }) {
  return (
    <SettingsSubsection scope="factory" title="Environment">
      <SettingsContainer>
        <SettingsSkeleton
          label={label}
          rows={3}
          placeholder={
            <SettingsRow
              aria-hidden
              label={<SkeletonText line="text-label" className="w-28 motion-reduce:before:animate-none" />}
              description={
                <SkeletonText line="text-caption" className="w-48 max-w-full motion-reduce:before:animate-none" />
              }
            >
              <Skeleton className="h-control-sm w-55 max-w-full rounded-full motion-reduce:before:animate-none" />
            </SettingsRow>
          }
        />
      </SettingsContainer>
    </SettingsSubsection>
  );
}

function EnvironmentBlocks({ factoryId, environment }: { factoryId: string; environment: FactoryEnvironmentPayload }) {
  const { save, disabled } = useEnvironmentSave(factoryId);
  const canBuild = environment.sandbox.capabilities.builds.available && environment.buildTriggers !== undefined;
  return (
    <>
      <SettingsSubsection
        scope="factory"
        title="Environment"
        description={`How each sandbox is set up. ${providerLine(environment.sandbox.provider)}`}
      >
        <WorkspaceSetupBlock
          workdir={environment.sandboxWorkingDirectory}
          command={environment.workspaceSetupCommand}
          disabled={disabled}
          onSave={save}
        >
          <SandboxBlock environment={environment} disabled={disabled} onSave={save} />
        </WorkspaceSetupBlock>
      </SettingsSubsection>
      <SettingsSubsection
        scope="factory"
        title="Environment variables"
        action={<AddSandboxEnvButton factoryId={factoryId} />}
        description="Added to every sandbox in this Factory."
      >
        <SandboxEnvsBlock factoryId={factoryId} />
      </SettingsSubsection>
      {canBuild && (
        <SettingsSubsection
          scope="factory"
          title="Builds"
          description="The template image built ahead of sessions, and when it rebuilds."
          action={<BuildNow factoryId={factoryId} environment={environment} />}
        >
          <SettingsContainer>
            <BuildTriggersRows triggers={environment.buildTriggers!} disabled={disabled} onSave={save} />
          </SettingsContainer>
        </SettingsSubsection>
      )}
      {canBuild && <BuildHistory factoryId={factoryId} environment={environment} />}
    </>
  );
}

function BuildNow({ factoryId, environment }: { factoryId: string; environment: FactoryEnvironmentPayload }) {
  const requestBuild = useRequestEnvironmentBuildMutation();
  const buildQuery = useEnvironmentBuildQuery(factoryId, environment.build?.buildId);

  const buildNow = () =>
    requestBuild.mutate(
      { factoryId },
      {
        onSuccess: started => {
          if (started.outcome === 'started') toast.success('Build started');
          else if (started.reason === 'starting' || started.reason === 'in_progress')
            toast.info('A build is already running');
          else toast.error(`Build not started: ${started.reason ?? started.outcome}`);
        },
        onError: err => toast.error(err instanceof Error ? err.message : 'Failed to start the build'),
      },
    );

  return (
    <EnvironmentBuildStatus
      lastBuild={environment.build}
      build={buildQuery.data}
      requesting={requestBuild.isPending}
      onBuildNow={buildNow}
    />
  );
}

/**
 * The provider's build history, or, for a provider that keeps none, the last
 * build alone. The last build's row carries its live status.
 */
function BuildHistory({ factoryId, environment }: { factoryId: string; environment: FactoryEnvironmentPayload }) {
  const history = environment.sandbox.capabilities.builds.history;
  const buildsQuery = useEnvironmentBuildsQuery(factoryId, history);
  const lastBuildQuery = useEnvironmentBuildQuery(factoryId, environment.build?.buildId);
  const last = lastBuildQuery.data;
  const builds = history
    ? buildsQuery.data?.map(build => (build.buildId === last?.buildId ? { ...build, ...last } : build))
    : environment.build
      ? last && [{ ...last, startedAt: last.startedAt ?? environment.build.attemptedAt ?? undefined }]
      : [];
  const query = history ? buildsQuery : lastBuildQuery;
  const title = history ? 'Build history' : 'Latest build';
  // `?repo=<dir>` (from a repository's build error) opens the latest build's log at that repository.
  const focusRepo = useSearchParams()[0].get('repo') ?? undefined;
  const latestBuildId = builds?.[0]?.buildId;
  return (
    <SettingsSubsection scope="factory" title={title}>
      <EnvironmentBuildHistory
        label={title}
        builds={builds}
        openLatest={focusRepo !== undefined}
        error={
          query.isError ? (query.error instanceof Error ? query.error.message : 'Failed to load builds') : undefined
        }
        renderDetail={build => (
          <BuildDetail
            key={build.buildId}
            factoryId={factoryId}
            build={build}
            focusRepo={build.buildId === latestBuildId ? focusRepo : undefined}
          />
        )}
      />
    </SettingsSubsection>
  );
}

function BuildDetail({
  factoryId,
  build,
  focusRepo,
}: {
  factoryId: string;
  build: EnvironmentBuild;
  focusRepo?: string;
}) {
  const log = useEnvironmentBuildLog(factoryId, build);
  // Opened from a link at a repository: bring the log into view, since it sits below the settings.
  const container = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (focusRepo) container.current?.scrollIntoView?.({ block: 'start' });
  }, [focusRepo]);
  return (
    <div ref={container} className="scroll-mt-4">
      <EnvironmentBuildLog
        build={log.latest ?? build}
        lines={log.lines}
        live={log.live}
        caughtUp={log.caughtUp}
        error={log.error}
        onLoadMore={log.loadMore}
        focusRepo={focusRepo}
      />
    </div>
  );
}
