import { Button } from '@mastra/playground-ui/components/Button';
import { useApiConfig } from '../../../../api/config';
import { useFactoryAuth } from '../../../../hooks/useFactoryAuth';
import { platformGithubManageUrl } from '../../factory/services/platformConnect';
import { connectGithub, manageGithubConnection } from '../../workspaces/services/github';
import type { GithubStatus } from '../../workspaces/services/github';
import { ConnectionManagementButton } from './common/ConnectionManagementButton';
import { PlatformManageLink } from './PlatformProviderConnections';
import { IconChainLink3 } from '@mastra/playground-ui/icons/central/IconChainLink3';

export function GithubConnectButton() {
  const { baseUrl } = useApiConfig();
  return (
    <Button size="sm" icon={<IconChainLink3 />} aria-label="Connect GitHub" onClick={() => connectGithub(baseUrl)}>
      Connect
    </Button>
  );
}

export function GithubManageButton() {
  const { baseUrl } = useApiConfig();
  return (
    <ConnectionManagementButton aria-label="Manage GitHub connection" onClick={() => manageGithubConnection(baseUrl)}>
      Manage
    </ConnectionManagementButton>
  );
}

/** Manage a switched org's GitHub app on the platform: its connection's page in the Factory's project. */
export function GithubPlatformManageLink({ status }: { status: GithubStatus }) {
  const auth = useFactoryAuth();
  return (
    <PlatformManageLink provider="github" href={platformGithubManageUrl(status, auth.data?.user?.organizationId)} />
  );
}
