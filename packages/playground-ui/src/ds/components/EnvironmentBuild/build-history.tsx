import { useEffect, useState } from 'react';
import type { ReactNode } from 'react';
import { EnvironmentBuildLog } from './build-log';
import { EnvironmentBuildTime } from './build-time';
import { ENVIRONMENT_BUILD_STATUS, isEnvironmentBuildActive } from './environment-build';
import type { EnvironmentBuild } from './environment-build';
import { Badge } from '@/ds/components/Badge';
import { CopyButton } from '@/ds/components/CopyButton';
import { DisclosureChevron } from '@/ds/components/DisclosureChevron';
import { Notice } from '@/ds/components/Notice';
import { Txt } from '@/ds/components/Txt';
import { SettingsContainer, SettingsEmptyRow, SettingsNoticeRow, SettingsSkeleton } from '@/ds/new/settings';
import { focusRing } from '@/ds/primitives/transitions';
import { cn } from '@/lib/utils';

/**
 * Builds, newest first. A row opens to `renderDetail`, which reads that
 * build's error and log; without it, a row shows the error and log lines the
 * build already carries. The newest build starts open while it runs or when
 * it failed.
 */
export function EnvironmentBuildHistory({
  builds,
  error,
  label = 'Build history',
  renderDetail = carriedDetail,
  openLatest = false,
}: {
  builds: EnvironmentBuild[] | undefined;
  error: string | undefined;
  label?: string;
  renderDetail?: (build: EnvironmentBuild) => ReactNode;
  /** Opens the newest build whatever its status, e.g. when a link asked for its log. */
  openLatest?: boolean;
}) {
  // Only the loaded builds make a list; the error, skeleton and empty row are single rows of the same card.
  const listed = !error && builds !== undefined && builds.length > 0;
  return (
    <SettingsContainer role={listed ? 'list' : undefined} aria-label={listed ? label : undefined}>
      <BuildHistoryRows builds={builds} error={error} renderDetail={renderDetail} openLatest={openLatest} />
    </SettingsContainer>
  );
}

function BuildHistoryRows({
  builds,
  error,
  renderDetail,
  openLatest,
}: {
  builds: EnvironmentBuild[] | undefined;
  error: string | undefined;
  renderDetail: (build: EnvironmentBuild) => ReactNode;
  openLatest: boolean;
}) {
  // Rows the reader opened or closed, plus rows that opened on their own; the rest follow the default.
  const [toggled, setToggled] = useState<Record<string, boolean>>({});
  const autoOpen = builds?.[0] && (openLatest || opensByDefault(builds[0])) ? builds[0].buildId : undefined;
  // A row that opened on its own stays open when its build finishes, so it doesn't close under the reader.
  useEffect(() => {
    if (autoOpen) setToggled(previous => (autoOpen in previous ? previous : { ...previous, [autoOpen]: true }));
  }, [autoOpen]);

  if (error) {
    return (
      <SettingsNoticeRow>
        <Notice variant="destructive">{error}</Notice>
      </SettingsNoticeRow>
    );
  }
  if (!builds) return <SettingsSkeleton label="Loading build history" rows={3} />;
  if (builds.length === 0) return <SettingsEmptyRow>No builds yet.</SettingsEmptyRow>;

  return (
    <>
      {builds.map((build, index) => {
        const status = ENVIRONMENT_BUILD_STATUS[build.status];
        const expanded = toggled[build.buildId] ?? (index === 0 && (openLatest || opensByDefault(build)));
        return (
          <div key={build.buildId} role="listitem" className="flex flex-col gap-3">
            <div className="flex items-center gap-1">
              <button
                type="button"
                className={cn('flex min-w-0 flex-1 items-center gap-3 rounded-sm text-left', focusRing)}
                aria-expanded={expanded}
                aria-label={`Build ${build.buildId}`}
                onClick={() => setToggled(previous => ({ ...previous, [build.buildId]: !expanded }))}
              >
                <DisclosureChevron direction="right" className="size-icon-sm" />
                <Badge size="sm" variant={status.variant}>
                  {status.label}
                </Badge>
                {(build.finishedAt ?? build.startedAt) && (
                  <EnvironmentBuildTime iso={build.finishedAt ?? build.startedAt ?? ''} />
                )}
                <Txt
                  as="span"
                  font="mono"
                  variant="meta"
                  tone="muted"
                  className="ml-auto max-w-48 min-w-0 truncate"
                  title={build.templateId ?? build.buildId}
                >
                  {build.templateId ?? build.buildId}
                </Txt>
              </button>
              <CopyButton content={build.templateId ?? build.buildId} tooltip="Copy ID" />
            </div>
            {expanded && renderDetail(build)}
          </div>
        );
      })}
    </>
  );
}

/** The error and log lines a build already carries, for callers that don't read each build. */
function carriedDetail(build: EnvironmentBuild): ReactNode {
  return (
    <EnvironmentBuildLog
      build={build}
      lines={build.logs ?? []}
      live={isEnvironmentBuildActive(build)}
      caughtUp
      error={undefined}
      onLoadMore={() => {}}
    />
  );
}

function opensByDefault(build: EnvironmentBuild): boolean {
  return isEnvironmentBuildActive(build) || build.status === 'failed';
}
