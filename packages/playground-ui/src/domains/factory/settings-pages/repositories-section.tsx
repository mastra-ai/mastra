import type { ElementType, ReactNode } from 'react';

import { SettingsSubsection } from '../preferences/settings-subsection';
import { useFactorySettingsSlice } from './factory-settings-host';
import { Notice } from '@/ds/components/Notice';
import { Skeleton, SkeletonText } from '@/ds/components/Skeleton';
import { Txt } from '@/ds/components/Txt';

import { SettingsContainer, SettingsItem, SettingsSkeleton } from '@/ds/new/settings';

import type { LinkComponentProps } from '@/ds/types/link-component';

export type SettingsRepositories =
  | { status: 'pending' }
  | { status: 'error'; message: string }
  | { status: 'empty'; message: string }
  | {
      status: 'success';
      /** Shown in the description, e.g. the Factory or agent name. */
      ownerName: string;
      /** Source control accounts, above the list. */
      connections?: ReactNode;
      /** The repository list and add flow. */
      panel: ReactNode;
      /** Rows after the list, e.g. GitHub tokens. */
      extras?: ReactNode;
      /** Where sandbox resources and workspace setup live. */
      setup?: { href: string; label: string };
    };

export interface FactorySettingsRepositories {
  title?: string;
  repositories: SettingsRepositories;
  LinkComponent: ElementType<LinkComponentProps>;
}

export function RepositoriesSection() {
  const { title = 'Added to this Factory', repositories, LinkComponent } = useFactorySettingsSlice('repositories');

  if (repositories.status === 'pending') {
    return (
      <SettingsSubsection scope="factory" title={title}>
        <SettingsContainer>
          <SettingsSkeleton variant="item" label="Loading repositories" />
        </SettingsContainer>
      </SettingsSubsection>
    );
  }
  if (repositories.status === 'error') return <Notice variant="destructive">{repositories.message}</Notice>;
  if (repositories.status === 'empty') return <Notice variant="info">{repositories.message}</Notice>;

  return (
    <>
      {repositories.connections}
      <SettingsSubsection
        scope="factory"
        title={title}
        description={`Repositories agents in ${repositories.ownerName} can edit. Pre-cloned repositories are set up in this order.`}
      >
        {repositories.panel}
      </SettingsSubsection>
      {repositories.extras}
      {repositories.setup && (
        <Txt as="p" variant="meta" tone="muted">
          Configure sandbox resources and workspace setup in{' '}
          <LinkComponent href={repositories.setup.href} className="underline">
            {repositories.setup.label}
          </LinkComponent>
          .
        </Txt>
      )}
    </>
  );
}

/**
 * A Factory's repository rows while their configuration loads, one per linked repository: the drag handle's place,
 * the provider mark, the name and Remove, as `RepositoryList` draws them.
 */
export function RepositoryRowsSkeleton({ rows }: { rows: number }) {
  return (
    <SettingsSkeleton
      label="Loading repository configuration"
      rows={rows}
      placeholder={
        <SettingsItem
          aria-hidden
          media={
            <>
              <span className="size-control-sm shrink-0" />
              <Skeleton className="size-avatar-md shrink-0 rounded-lg" />
            </>
          }
          title={<SkeletonText line="text-label" className="w-32" />}
        >
          <Skeleton className="h-control-sm w-20 rounded-full" />
        </SettingsItem>
      }
    />
  );
}
