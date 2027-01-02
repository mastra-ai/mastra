import type { ChatPlatform } from '@internal/factory-contract';
import { Breadcrumb, Crumb } from '@mastra/playground-ui/components/Breadcrumb';
import { Button } from '@mastra/playground-ui/components/Button';
import { Metadata } from '@mastra/playground-ui/components/Metadata';
import { PageHeader } from '@mastra/playground-ui/components/PageHeader';
import { Select, SelectContent, SelectItem, SelectTrigger } from '@mastra/playground-ui/components/Select';
import { toast } from '@mastra/playground-ui/components/Toaster';
import { Txt } from '@mastra/playground-ui/components/Txt';
import { CHAT_PLATFORM_DISPLAY } from '@mastra/playground-ui/domains/chat/transcript/services/chat-platforms';
import { focusRing } from '@mastra/playground-ui/primitives/transitions';
import { Link, useParams } from 'react-router';

import { useApiConfig } from '../../api/config';
import {
  useChannelAccountsQuery,
  useDisconnectChannelAccountMutation,
  useSetDefaultFactoryMutation,
} from '../../hooks/useChannelAccounts';
import { useFactoriesQuery } from '../../hooks/useFactories';
import { IdentityWithTooltip } from '../domains/settings/components/IdentityWithTooltip';
import {
  SettingsContainer,
  SettingsItem,
  SettingsItemIcon,
  SettingsRow,
  SettingsSkeleton,
} from '@mastra/playground-ui/new/settings';

import { ChatNotConfigured } from '../domains/settings/components/ConnectedAccountsSection';
import { SettingsSubsection } from '../domains/settings/components/SettingsSubsection';
import { connectChatUrl } from '../domains/settings/services/channelAccounts';
import type { ConnectedChannelAccount } from '../domains/settings/services/channelAccounts';
import { SettingsPageLayout } from './SettingsPage';
import { IconChevronRightMedium } from '@mastra/playground-ui/icons/central/IconChevronRightMedium';

const linkedDateFormatter = new Intl.DateTimeFormat(undefined, {
  dateStyle: 'long',
  timeStyle: 'short',
});

export function SlackConnectionPage() {
  return <ChatConnectionPage platform="slack" />;
}

export function DiscordConnectionPage() {
  return <ChatConnectionPage platform="discord" />;
}

function ChatConnectionPage({ platform }: { platform: ChatPlatform }) {
  const { factoryId } = useParams();
  const { name, Icon } = CHAT_PLATFORM_DISPLAY[platform];
  return (
    <SettingsPageLayout
      breadcrumbs={
        <Breadcrumb label="Breadcrumb" className="min-w-0 flex-1 overflow-hidden">
          <Crumb as={Link} to={factoryId ? `/factories/${factoryId}/settings/connections` : '/'}>
            Connections
          </Crumb>
          <Crumb as="span" isCurrent>
            {name}
          </Crumb>
        </Breadcrumb>
      }
      header={
        <PageHeader>
          <PageHeader.Icon>
            <Icon />
          </PageHeader.Icon>
          <PageHeader.Title>{name}</PageHeader.Title>
          <PageHeader.Description>Start and continue Factory sessions from {name}.</PageHeader.Description>
        </PageHeader>
      }
    >
      <ChatConnectionSettings platform={platform} />
    </SettingsPageLayout>
  );
}

function ChatConnectionSettings({ platform }: { platform: ChatPlatform }) {
  const { name, Icon } = CHAT_PLATFORM_DISPLAY[platform];
  const { factoryId } = useParams<{ factoryId: string }>();
  const { baseUrl } = useApiConfig();
  const accountsQuery = useChannelAccountsQuery();
  const factoriesQuery = useFactoriesQuery();
  const disconnectMutation = useDisconnectChannelAccountMutation();
  const setDefaultFactoryMutation = useSetDefaultFactoryMutation();

  const accounts = accountsQuery.data?.accounts.filter(candidate => candidate.platform === platform) ?? [];
  const canConnect = accountsQuery.data?.canConnect ?? false;
  const factories = factoriesQuery.data ?? [];

  const connect = () => {
    window.location.assign(connectChatUrl(baseUrl, platform, factoryId));
  };

  const disconnect = (account: ConnectedChannelAccount) => {
    disconnectMutation.mutate(
      {
        platform: account.platform,
        externalTeamId: account.externalTeamId,
        externalUserId: account.externalUserId,
      },
      {
        onSuccess: deleted => {
          if (deleted) toast.success(`Disconnected ${name} account`);
          else toast.error('Account was already disconnected');
        },
        onError: error => toast.error(error instanceof Error ? error.message : 'Failed to disconnect account'),
      },
    );
  };

  const setDefaultFactory = (account: ConnectedChannelAccount, factoryProjectId: string) => {
    setDefaultFactoryMutation.mutate(
      {
        platform: account.platform,
        externalTeamId: account.externalTeamId,
        externalUserId: account.externalUserId,
        factoryProjectId,
      },
      {
        onSuccess: () => {
          const factoryName = factories.find(factory => factory.id === factoryProjectId)?.name ?? factoryProjectId;
          toast.success(`${name} sessions will go to ${factoryName}`);
        },
        onError: error => toast.error(error instanceof Error ? error.message : 'Failed to set default factory'),
      },
    );
  };

  return (
    <>
      {accountsQuery.isPending ? (
        <SettingsSubsection scope="personal" title="Connection">
          <SettingsContainer>
            <SettingsSkeleton variant="item" label={`Loading ${name} connection`} rows={1} />
          </SettingsContainer>
        </SettingsSubsection>
      ) : accountsQuery.error ? (
        <Txt as="p" variant="caption" className="text-destructive-foreground">
          {accountsQuery.error instanceof Error ? accountsQuery.error.message : `Failed to load ${name} connection`}
        </Txt>
      ) : accountsQuery.data.platform !== platform ||
        accountsQuery.data.reason === 'not_registered' ||
        accountsQuery.data.unavailable ? (
        <SettingsSubsection scope="personal" title="Connection">
          <ChatNotConfigured platform={platform} />
        </SettingsSubsection>
      ) : accounts.length === 0 ? (
        <SettingsSubsection scope="personal" title="Connection">
          <SettingsContainer>
            <button
              type="button"
              disabled={!canConnect}
              onClick={connect}
              className={`group hover:bg-fill block w-full cursor-pointer rounded-xl text-left transition-colors disabled:cursor-not-allowed disabled:opacity-50 ${focusRing}`}
            >
              <SettingsItem
                media={
                  <SettingsItemIcon>
                    <Icon />
                  </SettingsItemIcon>
                }
                title={name}
                description={canConnect ? 'Not connected' : `${name} connection is not configured`}
              >
                <Txt
                  as="span"
                  variant="caption"
                  tone="muted"
                  className="group-hover:text-foreground flex items-center gap-2"
                >
                  Connect {name}
                  <IconChevronRightMedium aria-hidden="true" />
                </Txt>
              </SettingsItem>
            </button>
          </SettingsContainer>
        </SettingsSubsection>
      ) : (
        <>
          <SettingsSubsection scope="personal" title={accounts.length === 1 ? 'Connection' : 'Connections'}>
            <SettingsContainer>
              {accounts.map(account => (
                <SettingsItem
                  key={`${account.externalTeamId}:${account.externalUserId}`}
                  media={
                    <SettingsItemIcon>
                      <Icon />
                    </SettingsItemIcon>
                  }
                  title={
                    <Metadata>
                      {/* A Discord account isn't tied to a server. */}
                      {platform === 'slack' && (
                        <Metadata.Item>
                          <IdentityWithTooltip
                            label={account.externalTeamName ?? 'Slack workspace'}
                            idLabel="Workspace ID"
                            id={account.externalTeamId}
                          />
                        </Metadata.Item>
                      )}
                      <Metadata.Item>
                        <IdentityWithTooltip
                          label={account.externalUserName ?? account.externalUserId}
                          idLabel={`${name} user ID`}
                          id={account.externalUserId}
                        />
                      </Metadata.Item>
                    </Metadata>
                  }
                  description={`Connected ${linkedDateFormatter.format(new Date(account.linkedAt))}`}
                />
              ))}
            </SettingsContainer>
          </SettingsSubsection>

          <SettingsSubsection scope="personal" title="Session behavior">
            <SettingsContainer>
              {accounts.map(account => (
                <SettingsRow
                  key={`${account.externalTeamId}:${account.externalUserId}`}
                  label={
                    accounts.length > 1
                      ? `Default factory for ${account.externalUserName ?? account.externalUserId}`
                      : 'Default factory'
                  }
                  description={`New ${name} sessions are routed to this Factory.`}
                >
                  <Select
                    value={account.defaultFactoryProjectId ?? ''}
                    disabled={factories.length === 0 || setDefaultFactoryMutation.isPending}
                    onValueChange={factoryProjectId => setDefaultFactory(account, factoryProjectId)}
                  >
                    <SelectTrigger
                      size="sm"
                      aria-label={`Default factory for ${account.externalUserName ?? account.externalUserId}`}
                    >
                      <Txt as="span" variant="caption">
                        {factories.find(factory => factory.id === account.defaultFactoryProjectId)?.name ??
                          'Set default factory'}
                      </Txt>
                    </SelectTrigger>
                    <SelectContent>
                      {factories.map(factory => (
                        <SelectItem key={factory.id} value={factory.id}>
                          {factory.name}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </SettingsRow>
              ))}
            </SettingsContainer>
          </SettingsSubsection>

          <SettingsSubsection scope="personal" title="Danger zone">
            <SettingsContainer>
              {accounts.map(account => (
                <SettingsRow
                  key={`${account.externalTeamId}:${account.externalUserId}`}
                  label={`Disconnect ${name}`}
                  description={
                    <span>
                      {name} messages from{' '}
                      <Txt as="strong" variant="label">
                        <IdentityWithTooltip
                          label={account.externalUserName ?? account.externalUserId}
                          idLabel={`${name} user ID`}
                          id={account.externalUserId}
                        />
                      </Txt>{' '}
                      will no longer start or continue Factory sessions.
                    </span>
                  }
                >
                  <Button
                    size="sm"
                    aria-label={`Disconnect ${account.externalUserName ?? account.externalUserId}`}
                    onClick={() => disconnect(account)}
                    disabled={disconnectMutation.isPending}
                    loading={
                      disconnectMutation.isPending &&
                      disconnectMutation.variables.externalTeamId === account.externalTeamId &&
                      disconnectMutation.variables.externalUserId === account.externalUserId
                    }
                  >
                    Disconnect
                  </Button>
                </SettingsRow>
              ))}
            </SettingsContainer>
          </SettingsSubsection>
        </>
      )}
    </>
  );
}
