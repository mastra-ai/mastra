import type { ChatPlatform } from '@internal/factory-contract';
import { Metadata } from '@mastra/playground-ui/components/Metadata';
import { Button } from '@mastra/playground-ui/components/Button';
import { CHAT_PLATFORM_DISPLAY } from '@mastra/playground-ui/domains/chat/transcript/services/chat-platforms';
import { Link, useParams } from 'react-router';

import { useApiConfig } from '../../../../api/config';
import { useChannelAccountsQuery } from '../../../../hooks/useChannelAccounts';
import { connectChatUrl } from '../services/channelAccounts';
import { SettingsContainer, SettingsSkeleton } from '@mastra/playground-ui/new/settings';
import { ConnectionManagementButton } from './common/ConnectionManagementButton';
import { IntegrationItem } from './IntegrationItem';
import { RetryRow } from './common/ConnectionStateRows';
import { IconChainLink3 } from '@mastra/playground-ui/icons/central/IconChainLink3';
import { IconSquareArrowTopRight } from '@mastra/playground-ui/icons/central/IconSquareArrowTopRight';

// Env vars alone do not prove the deployment registers the platform's integration.
export function ChatNotConfigured({ platform }: { platform: ChatPlatform }) {
  return (
    <SettingsContainer>
      <ChatUnavailableRow platform={platform} />
    </SettingsContainer>
  );
}

// Each factory uses its own app on the platform, so point to the guide for creating one.
function ChatUnavailableRow({ platform }: { platform: ChatPlatform }) {
  const { name } = CHAT_PLATFORM_DISPLAY[platform];
  const setupDocsUrl = `https://factory.mastra.ai/configure/${platform}#create-your-own-${platform}-app`;
  return (
    <IntegrationItem provider={platform} name={name} description={`${name} is not set up for this factory.`}>
      <Button
        size="sm"
        render={<a href={setupDocsUrl} target="_blank" rel="noopener noreferrer" />}
        iconEnd={<IconSquareArrowTopRight aria-hidden />}
      >
        Set up {name}
      </Button>
    </IntegrationItem>
  );
}

export function ConnectedAccountsSection() {
  const { factoryId } = useParams<{ factoryId: string }>();
  const { baseUrl } = useApiConfig();
  const accountsQuery = useChannelAccountsQuery();

  if (accountsQuery.isPending) {
    return <SettingsSkeleton variant="item" label="Loading connected accounts" rows={1} />;
  }

  if (accountsQuery.error) {
    // Only an earlier load says which platform this Factory runs on.
    const loadedPlatform = accountsQuery.data?.platform;
    return (
      <RetryRow
        label={loadedPlatform ? CHAT_PLATFORM_DISPLAY[loadedPlatform].name : 'Chat'}
        provider={loadedPlatform}
        errorMsg={
          accountsQuery.error instanceof Error ? accountsQuery.error.message : 'Failed to load connected accounts'
        }
        onRetry={() => void accountsQuery.refetch()}
      />
    );
  }

  const { platform, canConnect, reason, unavailable } = accountsQuery.data;
  if (reason === 'not_registered' || unavailable) {
    return <ChatUnavailableRow platform="slack" />;
  }

  const { name } = CHAT_PLATFORM_DISPLAY[platform];
  const accounts = accountsQuery.data.accounts.filter(account => account.platform === platform);

  if (accounts.length === 0) {
    return (
      <IntegrationItem
        provider={platform}
        name={name}
        description={canConnect ? undefined : `${name} sign-in is not configured on this server.`}
      >
        <Button
          size="sm"
          icon={<IconChainLink3 />}
          disabled={!canConnect}
          onClick={() => window.location.assign(connectChatUrl(baseUrl, platform, factoryId))}
        >
          Connect {name}
        </Button>
      </IntegrationItem>
    );
  }

  return accounts.map((account, index) => (
    <IntegrationItem
      key={`${account.externalTeamId}:${account.externalUserId}`}
      provider={platform}
      name={name}
      description={
        <Metadata>
          <Metadata.Item>{account.externalUserName || account.externalUserId}</Metadata.Item>
          {/* A Discord account isn't tied to a server. */}
          {platform === 'slack' && <Metadata.Item>{account.externalTeamName || account.externalTeamId}</Metadata.Item>}
        </Metadata>
      }
    >
      {index === 0 && factoryId && (
        <ConnectionManagementButton render={<Link to={`/factories/${factoryId}/settings/connections/${platform}`} />}>
          Configure {name}
        </ConnectionManagementButton>
      )}
    </IntegrationItem>
  ));
}
