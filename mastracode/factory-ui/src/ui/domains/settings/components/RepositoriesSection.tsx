import {
  FactorySettingsHostContext,
  RepositoriesSection as SharedRepositoriesSection,
} from '@mastra/playground-ui/domains/factory';
import type { SettingsRepositories } from '@mastra/playground-ui/domains/factory';
import type { AnchorHTMLAttributes } from 'react';
import { Link, useParams } from 'react-router';

import { useFactoryQuery } from '../../../../hooks/useFactories';
import { useGithubStatusQuery } from '../../../../hooks/useGithubStatus';
import { ConnectRepositoriesPanel } from '../../workspaces';
import { settingsSectionPath } from '../settingsSections';
import { GithubPatBlock } from './GithubPatBlock';
import { SourceControlConnections } from './SourceControlConnections';

function RouterLink({ href = '', ...props }: AnchorHTMLAttributes<HTMLAnchorElement>) {
  return <Link to={href} {...props} />;
}

function useFactoryRepositories(): SettingsRepositories {
  const { factoryId } = useParams<{ factoryId: string }>();
  const factoryQuery = useFactoryQuery(factoryId);
  const githubConnected = useGithubStatusQuery().data?.connected === true;
  const activeFactory = factoryQuery.data;

  if (factoryQuery.isLoading) return { status: 'pending' };
  if (factoryQuery.isError && !activeFactory) return { status: 'error', message: factoryQuery.error.message };
  if (!activeFactory) return { status: 'empty', message: 'Select a factory to manage its repositories.' };

  const githubRelevant =
    githubConnected || activeFactory.repositories.some(repository => repository.provider !== 'gitlab');
  return {
    status: 'success',
    ownerName: activeFactory.name,
    connections: <SourceControlConnections />,
    panel: <ConnectRepositoriesPanel key={activeFactory.id} factory={activeFactory} />,
    extras: githubRelevant ? <GithubPatBlock /> : undefined,
    setup: { href: settingsSectionPath(activeFactory.id, 'factory'), label: 'Manage Factory' },
  };
}

export function RepositoriesSection() {
  const repositories = useFactoryRepositories();
  return (
    <FactorySettingsHostContext.Provider value={{ repositories: { repositories, LinkComponent: RouterLink } }}>
      <SharedRepositoriesSection />
    </FactorySettingsHostContext.Provider>
  );
}
