import { Fragment } from 'react';
import type { ReactNode } from 'react';

import { SkeletonRows } from '../board/skeleton-rows';
import { SettingsSubsection } from '../preferences/settings-subsection';

import { useFactorySettingsSlice } from './factory-settings-host';
import type { IntakeSourceListing } from './intake-source-listing';

import { Button } from '@/ds/components/Button';
import { Skeleton, SkeletonText } from '@/ds/components/Skeleton';
import { Txt } from '@/ds/components/Txt';
import { IconArrowRotateCounterClockwise } from '@/ds/icons/central/IconArrowRotateCounterClockwise';
import { IconSquareArrowTopRight } from '@/ds/icons/central/IconSquareArrowTopRight';
import { SettingsContainer, SettingsItem, SettingsRow } from '@/ds/new/settings';
import type { LinkComponent } from '@/ds/types/link-component';

export interface IntakeSettingsSource {
  id: string;
  listing: IntakeSourceListing;
  /** The host's card for this source. */
  content: ReactNode;
}

export type IntakeSettingsSources =
  | { status: 'pending' }
  | { status: 'error'; onRetry: () => void }
  | { status: 'success'; sources: readonly IntakeSettingsSource[] };

/** What the Work Intake section reads: each source's card, and where boards set which of them takes each item. */
export interface FactorySettingsIntake {
  sources: IntakeSettingsSources;
  /** The board Rules page with the intake order; omitted when there's no board to link to. */
  rulesHref?: string;
  /** Where the host manages the accounts these sources connect through, e.g. Mastra Connect. */
  manage?: { href: string; label: string };
  LinkComponent: LinkComponent;
}

const SOURCES_DESCRIPTION =
  "The services that bring work into your organization's boards, and what each one brings in. A service with nothing selected brings in nothing.";

function IntakeSkeleton() {
  return (
    <SettingsSubsection scope="org" title="Sources" description={SOURCES_DESCRIPTION}>
      <SkeletonRows label="Loading intake sources" rows={4} className="gap-3">
        <SettingsContainer aria-hidden>
          <SettingsItem
            media={<Skeleton className="size-avatar-md shrink-0 rounded-lg motion-reduce:before:animate-none" />}
            title={<SkeletonText line="text-label" className="w-24 motion-reduce:before:animate-none" />}
            description={
              <SkeletonText line="text-caption" className="w-48 max-w-full motion-reduce:before:animate-none" />
            }
          >
            <Skeleton className="h-control-sm w-24 rounded-full motion-reduce:before:animate-none" />
          </SettingsItem>
        </SettingsContainer>
      </SkeletonRows>
    </SettingsSubsection>
  );
}

export function IntakeSection() {
  const { sources, rulesHref, manage, LinkComponent: Link } = useFactorySettingsSlice('intake');

  if (sources.status === 'pending') return <IntakeSkeleton />;
  if (sources.status === 'error') {
    return (
      <SettingsContainer>
        <SettingsRow label="Intake configuration is unavailable" description="Your sources could not be loaded.">
          <Button size="sm" variant="ghost" icon={<IconArrowRotateCounterClockwise />} onClick={sources.onRetry}>
            Retry
          </Button>
        </SettingsRow>
      </SettingsContainer>
    );
  }

  return (
    <SettingsSubsection
      scope="org"
      title="Sources"
      description={SOURCES_DESCRIPTION}
      action={
        manage && (
          <Button
            size="sm"
            iconEnd={<IconSquareArrowTopRight />}
            render={<a href={manage.href} target="_blank" rel="noreferrer" />}
          >
            {manage.label}
          </Button>
        )
      }
    >
      <div className="flex flex-col gap-3">
        {sources.sources.map(source =>
          source.listing === 'available' ? (
            <SettingsContainer key={source.id}>{source.content}</SettingsContainer>
          ) : (
            <Fragment key={source.id}>{source.content}</Fragment>
          ),
        )}
      </div>
      {rulesHref && (
        <Txt as="p" variant="caption" tone="muted">
          Which board takes each item is set in each board's Rules, in the{' '}
          <Link href={rulesHref} className="underline">
            intake order
          </Link>
          .
        </Txt>
      )}
    </SettingsSubsection>
  );
}
