import { Button } from '@mastra/playground-ui/components/Button';
import { Notice } from '@mastra/playground-ui/components/Notice';
import { Skeleton, SkeletonText } from '@mastra/playground-ui/components/Skeleton';
import {
  SettingsContainer,
  SettingsEmptyRow,
  SettingsItem,
  SettingsListHeader,
  SettingsNoticeRow,
  SettingsSkeleton,
} from '@mastra/playground-ui/new/settings';
import { IconArrowRotateCounterClockwise } from '@mastra/playground-ui/icons/central/IconArrowRotateCounterClockwise';
import { useRef, useState } from 'react';

import { useLinkRepositoryMutation, useUnlinkRepositoryMutation } from '../../../../hooks/useFactories';
import { useFactoryEnvironmentQuery } from '../../../../hooks/useFactoryEnvironment';
import { RepositoriesBlock } from '../../settings/components/environment/RepositoriesBlock';
import type { RepositoryProviders } from '../../settings/components/environment/RepositoriesBlock';
import { useEnvironmentSave } from '../../settings/components/environment/useEnvironmentSave';
import type { FactoryProject } from '../services/github';
import { AddRepositoryPicker } from './AddRepositoryPicker';
import { IconPlusMedium } from '@mastra/playground-ui/icons/central/IconPlusMedium';

export function ConnectRepositoriesPanel({ factory }: { factory: FactoryProject }) {
  const [adding, setAdding] = useState(false);
  const addButton = useRef<HTMLButtonElement>(null);
  const linkRepository = useLinkRepositoryMutation();
  const unlinkRepository = useUnlinkRepositoryMutation();
  const environmentQuery = useFactoryEnvironmentQuery(factory.id);
  const { save, disabled: saving } = useEnvironmentSave(factory.id);
  const mutationPending = saving || linkRepository.isPending || unlinkRepository.isPending;
  const providers: RepositoryProviders = Object.fromEntries(
    factory.repositories.map(repository => [repository.projectRepositoryId, repository.provider ?? 'github']),
  );
  const unlinkingId = unlinkRepository.isPending ? unlinkRepository.variables.projectRepositoryId : undefined;
  const repositoryCount = environmentQuery.data?.repositories.length ?? factory.repositories.length;
  const addRepository = (
    <Button
      ref={addButton}
      type="button"
      size="sm"
      icon={<IconPlusMedium />}
      disabled={mutationPending}
      onClick={() => {
        linkRepository.reset();
        setAdding(true);
      }}
    >
      Add repository
    </Button>
  );

  return (
    <>
      <SettingsContainer aria-label="Factory repositories">
        {repositoryCount === 0 ? (
          <SettingsEmptyRow action={addRepository}>No repositories</SettingsEmptyRow>
        ) : (
          <SettingsListHeader action={addRepository}>
            {repositoryCount === 1 ? '1 repository' : `${repositoryCount} repositories`}
          </SettingsListHeader>
        )}
        {environmentQuery.isPending && (
          <SettingsSkeleton
            label="Loading repository configuration"
            rows={2}
            placeholder={
              <SettingsItem
                aria-hidden
                media={
                  <>
                    <span className="size-control-sm flex shrink-0 items-center justify-center">
                      <Skeleton className="h-3 w-2 rounded-sm motion-reduce:before:animate-none" />
                    </span>
                    <Skeleton className="size-avatar-md shrink-0 rounded-lg motion-reduce:before:animate-none" />
                  </>
                }
                title={<SkeletonText line="text-label" className="w-32 motion-reduce:before:animate-none" />}
              >
                <Skeleton className="h-control-sm w-20 rounded-full motion-reduce:before:animate-none" />
              </SettingsItem>
            }
          />
        )}
        {environmentQuery.isError && (
          <SettingsNoticeRow>
            <Notice
              variant="destructive"
              action={
                <Button
                  variant="ghost"
                  size="sm"
                  icon={<IconArrowRotateCounterClockwise />}
                  loading={environmentQuery.isFetching}
                  onClick={() => void environmentQuery.refetch()}
                >
                  Retry repository configuration
                </Button>
              }
            >
              {environmentQuery.error.message}
            </Notice>
          </SettingsNoticeRow>
        )}
        {environmentQuery.data && (
          <RepositoriesBlock
            factoryId={factory.id}
            buildLogs={environmentQuery.data.sandbox.capabilities.builds.available}
            repositories={environmentQuery.data.repositories}
            providers={providers}
            disabled={mutationPending || environmentQuery.isError || adding}
            onSave={save}
            onRemove={projectRepositoryId =>
              unlinkRepository.mutate(
                { factoryProjectId: factory.id, projectRepositoryId },
                { onSuccess: () => requestAnimationFrame(() => addButton.current?.focus()) },
              )
            }
            removingId={unlinkingId}
            removeError={
              unlinkRepository.isError
                ? {
                    projectRepositoryId: unlinkRepository.variables.projectRepositoryId,
                    message: unlinkRepository.error.message,
                  }
                : undefined
            }
          />
        )}
      </SettingsContainer>
      {adding && (
        <AddRepositoryPicker
          factory={factory}
          addingRepository={linkRepository.isPending ? linkRepository.variables.repo : undefined}
          linkError={linkRepository.error ?? undefined}
          onOpenChange={setAdding}
          onAddRepository={repo =>
            linkRepository.mutate(
              { factoryProjectId: factory.id, repo },
              {
                onSuccess: () => {
                  setAdding(false);
                  // The first repository swaps the empty row for the list header, so the dialog's opener is new.
                  requestAnimationFrame(() => addButton.current?.focus());
                },
              },
            )
          }
        />
      )}
    </>
  );
}
