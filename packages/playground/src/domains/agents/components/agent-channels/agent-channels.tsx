import { Badge } from '@mastra/playground-ui/components/Badge';
import { Button } from '@mastra/playground-ui/components/Button';
import { Skeleton, SkeletonText } from '@mastra/playground-ui/components/Skeleton';
import { Txt } from '@mastra/playground-ui/components/Txt';
import { IconPlugin1 } from '@mastra/playground-ui/icons/central/IconPlugin1';
import { toast } from '@mastra/playground-ui/utils/toast';
import { useChannelPlatforms, useChannelInstallations, useDisconnectChannel } from '@mastra/react/hooks/agents';
import type { ChannelPlatformInfo } from '@mastra/react/hooks/agents';
import { Unplug } from 'lucide-react';
import { PlatformIcon } from './platform-icons';
import { useConnectChannelAction } from '@/domains/agents/hooks/use-connect-channel-action';
import { useReconcilePendingInstallOnFocus } from '@/domains/agents/hooks/use-reconcile-pending-install-on-focus';

export interface AgentChannelsProps {
  agentId: string;
}

export const AgentChannels = ({ agentId }: AgentChannelsProps) => {
  const { data: platforms, isLoading } = useChannelPlatforms();

  if (isLoading) {
    return (
      <div role="status" aria-label="Loading channels" className="flex items-center gap-3 py-2.5">
        <Skeleton className="size-5" />
        <SkeletonText line="text-body flex-1" className="w-24" />
        <Skeleton className="h-control-sm w-20" />
      </div>
    );
  }

  if (!platforms || platforms.length === 0) {
    return (
      <Txt variant="caption" tone="ink">
        No channel platforms configured.
      </Txt>
    );
  }

  return (
    <ul className="divide-y divide-border">
      {platforms.map(platform => (
        <ChannelRow key={platform.id} platform={platform} agentId={agentId} />
      ))}
    </ul>
  );
};

interface ChannelRowProps {
  platform: ChannelPlatformInfo;
  agentId: string;
}

function ChannelRow({ platform, agentId }: ChannelRowProps) {
  const { data: installations, isLoading } = useChannelInstallations({
    platform: platform.id,
    agentId: agentId,
    queryOptions: { enabled: Boolean(platform.id && agentId) },
  });
  const { connect, isConnecting } = useConnectChannelAction(platform.id);
  const { mutate: disconnect, isPending: isDisconnecting } = useDisconnectChannel({ platform: platform.id });

  const activeInstallation = installations?.find(i => i.status === 'active');
  const hasPendingInstall = installations?.some(i => i.status === 'pending') ?? false;
  useReconcilePendingInstallOnFocus({ platform: platform.id, agentId, hasPendingInstall });

  const handleConnect = () => {
    connect(agentId);
  };

  const handleDisconnect = () => {
    disconnect(agentId, {
      onError: (err: Error & { body?: { error?: string } }) => {
        toast.error(err.body?.error || err.message || 'Failed to disconnect channel');
      },
    });
  };

  return (
    <li className="flex items-center gap-3 py-2.5">
      <PlatformIcon platform={platform.id} className="h-5 w-5 shrink-0" />

      <span className="flex min-w-0 flex-1 flex-col">
        <Txt as="span" variant="body" tone="ink" className="truncate">
          {platform.name}
        </Txt>
        {activeInstallation ? (
          <Txt variant="meta" tone="muted" className="truncate">
            {activeInstallation.displayName || 'Workspace'}
          </Txt>
        ) : null}
      </span>

      {isLoading ? null : activeInstallation ? (
        <Badge variant="success" size="sm" indicator="dot">
          Connected
        </Badge>
      ) : !platform.isConfigured ? (
        <Badge variant="warning" size="sm" indicator="dot">
          Not configured
        </Badge>
      ) : null}

      {isLoading ? (
        <Skeleton className="h-control-sm w-20" />
      ) : activeInstallation ? (
        <Button
          icon={<Unplug />}
          size="sm"
          variant="ghost"
          onClick={handleDisconnect}
          className="shrink-0"
          loading={isDisconnecting}
        >
          Remove
        </Button>
      ) : platform.isConfigured ? (
        <Button icon={<IconPlugin1 />} size="sm" variant="default" onClick={handleConnect} loading={isConnecting}>
          Connect
        </Button>
      ) : null}
    </li>
  );
}
