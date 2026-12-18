import { GithubIntakeCard } from '@mastra/playground-ui/domains/factory';
import type { IntakeSectionProps } from '@mastra/playground-ui/domains/factory';
import type { UseQueryResult } from '@tanstack/react-query';
import { useFactoriesQuery } from '../../../../hooks/useFactories';
import type { GithubStatus } from '../../workspaces/services/github';
import { useIntakeSelection } from '../hooks/useIntakeSelection';
import { GithubConnectButton, GithubManageButton, GithubPlatformManageLink } from './GithubConnectionControls';

export function GithubIntakeSection({
  config,
  listed,
  statusQuery,
}: IntakeSectionProps & { statusQuery: UseQueryResult<GithubStatus> }) {
  const selection = useIntakeSelection('github');
  const dependabotSelection = useIntakeSelection('dependabot');
  const factoriesQuery = useFactoriesQuery();
  const slugs = [
    ...new Set(
      (factoriesQuery.data ?? []).flatMap(factory =>
        factory.repositories.filter(repository => repository.provider !== 'gitlab').map(repository => repository.slug),
      ),
    ),
  ];
  const status = statusQuery.data;
  // A switched org manages the GitHub app on the platform. One that hasn't switched sets GitHub up under
  // Source control; the legacy app is neither installed nor managed from here.
  const controls =
    status?.mode === 'connect'
      ? { connectButton: undefined, manageButton: <GithubPlatformManageLink status={status} /> }
      : status?.mode === 'legacy'
        ? { connectButton: undefined, manageButton: undefined }
        : { connectButton: <GithubConnectButton />, manageButton: <GithubManageButton /> };
  return (
    <GithubIntakeCard
      config={config}
      listed={listed}
      selection={selection}
      dependabotSelection={dependabotSelection}
      statusQuery={statusQuery}
      repositoriesQuery={{ ...factoriesQuery, data: factoriesQuery.data && slugs }}
      connectButton={controls.connectButton}
      manageButton={controls.manageButton}
    />
  );
}
