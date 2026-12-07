import { useState } from 'react';
import type { ReactNode } from 'react';
import { ENVIRONMENT_BUILD_STATUS, formatEnvironmentBuildTime, isEnvironmentBuildActive } from './environment-build';
import type { EnvironmentBuild } from './environment-build';
import { Badge } from '@/ds/components/Badge';
import { DisclosureChevron } from '@/ds/components/DisclosureChevron';
import { Notice } from '@/ds/components/Notice';
import { Txt } from '@/ds/components/Txt';
import { SettingsContainer, SettingsEmptyRow, SettingsNoticeRow, SettingsSkeleton } from '@/ds/new/settings';
import { focusRing } from '@/ds/primitives/transitions';
import { cn } from '@/lib/utils';

/**
 * Builds, newest first. A row opens to `renderDetail`, which reads that
 * build's error and log. The newest build starts open while it runs or when
 * it failed.
 */
export function EnvironmentBuildHistory({
  builds,
  error,
  label = 'Build history',
  renderDetail,
}: {
  builds: EnvironmentBuild[] | undefined;
  error: string | undefined;
  label?: string;
  renderDetail: (build: EnvironmentBuild) => ReactNode;
}) {
  // Only the loaded builds make a list; the error, skeleton and empty row are single rows of the same card.
  const listed = !error && builds !== undefined && builds.length > 0;
  return (
    <SettingsContainer role={listed ? 'list' : undefined} aria-label={listed ? label : undefined}>
      <BuildHistoryRows builds={builds} error={error} renderDetail={renderDetail} />
    </SettingsContainer>
  );
}

function BuildHistoryRows({
  builds,
  error,
  renderDetail,
}: {
  builds: EnvironmentBuild[] | undefined;
  error: string | undefined;
  renderDetail: (build: EnvironmentBuild) => ReactNode;
}) {
  // Rows the reader opened or closed; the rest follow the default.
  const [toggled, setToggled] = useState<Record<string, boolean>>({});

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
        const expanded =
          toggled[build.buildId] ?? (index === 0 && (isEnvironmentBuildActive(build) || build.status === 'failed'));
        return (
          <div key={build.buildId} role="listitem" className="flex flex-col gap-3">
            <button
              type="button"
              className={cn('flex w-full items-center gap-3 rounded-sm text-left', focusRing)}
              aria-expanded={expanded}
              aria-label={`Build ${build.buildId}`}
              onClick={() => setToggled(previous => ({ ...previous, [build.buildId]: !expanded }))}
            >
              <DisclosureChevron direction="right" className="size-icon-sm" />
              <Badge size="sm" variant={status.variant}>
                {status.label}
              </Badge>
              <Txt as="span" variant="meta" tone="muted">
                {build.finishedAt
                  ? formatEnvironmentBuildTime(build.finishedAt)
                  : build.startedAt
                    ? formatEnvironmentBuildTime(build.startedAt)
                    : ''}
              </Txt>
              <Txt
                as="span"
                font="mono"
                variant="meta"
                tone="muted"
                className="ml-auto max-w-48 truncate"
                title={build.templateId ?? build.buildId}
              >
                {build.templateId ?? build.buildId}
              </Txt>
            </button>
            {expanded && renderDetail(build)}
          </div>
        );
      })}
    </>
  );
}
