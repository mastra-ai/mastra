import type { AddRepositoryDialogProps } from './add-repository-dialog';
import { RepositoryProviderIcon } from './repository-list';
import { Button } from '@/ds/components/Button';
import { Metadata } from '@/ds/components/Metadata';
import { Txt } from '@/ds/components/Txt';
import { IconPlusMedium } from '@/ds/icons/central/IconPlusMedium';
import { SettingsContainer, SettingsItem, SettingsItemIcon, SettingsSkeleton } from '@/ds/new/settings';

type AvailableRepositoriesProps = Pick<
  AddRepositoryDialogProps,
  'repositories' | 'loading' | 'unavailableMessage' | 'emptyMessage' | 'addingKey' | 'onAdd'
> & { showEmpty: boolean };

export function AvailableRepositories({
  repositories,
  loading,
  showEmpty,
  unavailableMessage,
  emptyMessage,
  addingKey,
  onAdd,
}: AvailableRepositoriesProps) {
  if (loading) {
    return (
      <SettingsContainer>
        <SettingsSkeleton label="Loading available repositories" variant="item" rows={3} />
      </SettingsContainer>
    );
  }
  const message = unavailableMessage ?? (repositories.length === 0 && showEmpty ? emptyMessage : undefined);
  if (message) {
    return (
      <Txt as="p" variant="caption" tone="muted">
        {message}
      </Txt>
    );
  }
  if (repositories.length === 0) return null;
  return (
    <SettingsContainer aria-label="Available repositories">
      {repositories.map(repo => (
        <SettingsItem
          key={repo.key}
          media={
            <SettingsItemIcon>
              <RepositoryProviderIcon provider={repo.provider} />
            </SettingsItemIcon>
          }
          title={<span title={repo.fullName}>{repo.fullName}</span>}
          description={
            <Metadata>
              {repo.private !== undefined && <Metadata.Item>{repo.private ? 'Private' : 'Public'}</Metadata.Item>}
              {repo.defaultBranch && <Metadata.Item>Default branch: {repo.defaultBranch}</Metadata.Item>}
            </Metadata>
          }
        >
          <Button
            size="sm"
            icon={<IconPlusMedium />}
            aria-label={`Add ${repo.fullName}`}
            disabled={addingKey !== undefined}
            onClick={() => onAdd(repo)}
            loading={addingKey === repo.key}
          >
            Add
          </Button>
        </SettingsItem>
      ))}
    </SettingsContainer>
  );
}
